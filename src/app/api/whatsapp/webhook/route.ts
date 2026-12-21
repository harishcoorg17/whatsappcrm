import { recordCsatReply } from '@/lib/csat/csat-server';
import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption';
import { getMediaUrl, downloadMedia } from '@/lib/whatsapp/meta-api';
import { normalizePhone, phonesMatch } from '@/lib/whatsapp/phone-utils';
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature';
import { runAutomationsForTrigger } from '@/lib/automations/engine';
import { dispatchInboundToFlows } from '@/lib/flows/engine';
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook';
import { isCoexistenceField } from '@/lib/whatsapp/coexistence-events';
import { handleCoexistenceChange } from '@/lib/whatsapp/coexistence-store';
import { resolveTenantRoute } from '@/lib/whatsapp/number-routing';
import { applyInboundRules } from '@/lib/whatsapp/inbound-rules';
import { emitWebhookEvent } from '@/lib/webhooks/deliver';
import { handleConsentKeyword } from '@/lib/whatsapp/consent';
import { runAiAgent } from '@/lib/ai/agent';
import {
  THANK_YOU_REPLY,
  detectOutreach,
  thankYouSentRecently,
} from '@/lib/ai/outreach';
import { engineSendText } from '@/lib/flows/meta-send';
import {
  UNSUPPORTED_AUTO_REPLY,
  buildUnsupportedText,
  unsupportedReplySentRecently,
} from '@/lib/whatsapp/unsupported-message';
import { parseTourEnquiry } from '@/lib/ai/tour-enquiry';
import { isAiReady } from '@/lib/ai/tour-facts';
import { persistAdReferral } from '@/lib/whatsapp/referral-store';
import {
  applyGroupEvent,
  isGroupWebhookField,
  parseGroupEvents,
} from '@/lib/whatsapp-groups/group-events';
import { supabaseGroupStore } from '@/lib/whatsapp-groups/group-store';
import {
  isGroupContactPhone,
  recordGroupMessage,
} from '@/lib/whatsapp-groups/group-chat';

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null;
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    );
  }
  return _adminClient;
}

interface WhatsAppMessage {
  id: string;
  from: string;
  /** Set when the message was written in a WhatsApp group (Groups API). */
  group_id?: string;
  timestamp: string;
  type: string;
  text?: { body: string };
  image?: { id: string; mime_type: string; caption?: string };
  video?: { id: string; mime_type: string; caption?: string };
  document?: {
    id: string;
    mime_type: string;
    filename?: string;
    caption?: string;
  };
  audio?: { id: string; mime_type: string };
  sticker?: { id: string; mime_type: string };
  location?: {
    latitude: number;
    longitude: number;
    name?: string;
    address?: string;
  };
  reaction?: { message_id: string; emoji: string };
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply';
    button_reply?: { id: string; title: string };
    list_reply?: { id: string; title: string; description?: string };
  };
  /** Template quick-reply button tap (distinct from `interactive`). */
  button?: { text?: string; payload?: string };
  /** Shared contact cards. */
  contacts?: Array<{ name?: { formatted_name?: string } }>;
  /** Meta attaches this to `type: "unsupported"` messages (e.g. code 131051). */
  errors?: Array<{ code?: number; title?: string; message?: string }>;
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string };
  /** Click-to-WhatsApp ad referral, on the first message after an ad click. */
  referral?: Record<string, unknown>;
}

interface WhatsAppWebhookEntry {
  id: string;
  changes: Array<{
    value: {
      messaging_product: string;
      metadata: {
        display_phone_number: string;
        phone_number_id: string;
      };
      contacts?: Array<{
        profile: { name: string };
        wa_id: string;
      }>;
      messages?: WhatsAppMessage[];
      statuses?: Array<{
        id: string;
        status: string;
        timestamp: string;
        recipient_id: string;
      }>;
    };
    field: string;
  }>;
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const mode = searchParams.get('hub.mode');
    const challenge = searchParams.get('hub.challenge');
    const verifyToken = searchParams.get('hub.verify_token');

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      );
    }

    // Check crm_tenants.verify_token first (multi-tenant / new installs).
    const { data: tenants } = await supabaseAdmin()
      .from('crm_tenants')
      .select('id, verify_token')
      .not('verify_token', 'is', null);

    for (const t of tenants ?? []) {
      if (!t.verify_token) continue;
      try {
        // verify_token may be encrypted or stored as plain text
        const plain = (() => {
          try {
            return decrypt(t.verify_token);
          } catch {
            return t.verify_token as string;
          }
        })();
        if (plain === verifyToken) {
          return new Response(challenge, {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
      } catch {
        // skip malformed row
      }
    }

    // Fallback: check whatsapp_config (legacy single-tenant installs).
    const { data: configs } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, verify_token')
      .then((r: { data: unknown; error: unknown }) => r); // silence type narrowing

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null;
    for (const config of (configs as Array<{
      id: string;
      verify_token: string;
    }> | null) ?? []) {
      if (!config.verify_token) continue;
      try {
        if (decrypt(config.verify_token) === verifyToken) {
          matchedConfig = config;
          break;
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      if (isLegacyFormat(matchedConfig.verify_token)) {
        void supabaseAdmin()
          .from('whatsapp_config')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error
              );
            }
          });
      }
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    // Last resort: plain-text env var verify token (no encryption needed)
    if (
      process.env.WEBHOOK_VERIFY_TOKEN &&
      process.env.WEBHOOK_VERIFY_TOKEN === verifyToken
    ) {
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      });
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    );
  } catch (error) {
    console.error('Error in webhook GET verification:', error);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    );
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await request.text();
  const signature = request.headers.get('x-hub-signature-256');

  if (!verifyMetaWebhookSignature(rawBody, signature)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature');
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 });
  }

  let body: { entry?: WhatsAppWebhookEntry[] };
  try {
    body = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  // One line per accepted delivery, so "Meta never called us" and "we dropped
  // it" can be told apart in the logs. Counts only, no message content.
  console.log('[webhook] delivery', JSON.stringify(summarizeWebhook(body)));

  // Process asynchronously so we can ack Meta within their timeout.
  processWebhook(body).catch((error) => {
    console.error('Error processing webhook:', error);
  });

  return NextResponse.json({ status: 'received' }, { status: 200 });
}

/** Non-sensitive shape of a delivery: fields, number ids and counts only. */
function summarizeWebhook(body: { entry?: WhatsAppWebhookEntry[] }) {
  return (body.entry ?? []).flatMap((entry) =>
    (entry.changes ?? []).map((change) => ({
      field: change.field,
      phoneNumberId: change.value?.metadata?.phone_number_id ?? null,
      messages: change.value?.messages?.length ?? 0,
      statuses: change.value?.statuses?.length ?? 0,
    }))
  );
}

async function processWebhook(body: { entry?: WhatsAppWebhookEntry[] }) {
  if (!body.entry) return;

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          { field: change.field, value: change.value as unknown },
          supabaseAdmin()
        );
        continue;
      }

      // Coexistence: messages sent from the WhatsApp Business app, the
      // one-time history import and the phone's contacts. They carry their
      // own payload shapes, so they never reach the inbound-message code.
      if (isCoexistenceField(change.field)) {
        const summary = await handleCoexistenceChange(supabaseAdmin(), {
          field: change.field,
          value: change.value as unknown,
        });
        console.log('[webhook] coexistence', JSON.stringify(summary));
        continue;
      }

      // Groups API: a group the CRM asked for was created (with its invite
      // link) or failed, or someone joined or left through the invite link.
      if (isGroupWebhookField(change.field)) {
        const store = supabaseGroupStore(supabaseAdmin());
        for (const event of parseGroupEvents(change.field, change.value)) {
          const outcome = await applyGroupEvent(store, event, {
            // Tell the connected system (Amstago) the group exists and where to join it.
            onActive: (group, inviteLink) =>
              emitWebhookEvent(supabaseAdmin(), {
                tenantId: group.tenant_id,
                type: 'group.created',
                data: {
                  group_id: group.id,
                  reference: group.external_ref,
                  name: group.name,
                  invite_url: inviteLink,
                },
              }),
          });
          console.log('[webhook] group', event.kind, outcome);
        }
        continue;
      }

      const value = change.value;

      // Handle status updates
      if (value.statuses) {
        for (const status of value.statuses) {
          await handleStatusUpdate(status);
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue;

      const phoneNumberId = value.metadata.phone_number_id;

      // ── Multi-tenant path: which tenant owns this number? ───────────────
      // A tenant can have several numbers (crm_tenant_numbers); the lookup
      // falls back to the tenant's primary number on crm_tenants.
      const tenantRow = await resolveTenantRoute(
        supabaseAdmin(),
        phoneNumberId
      );

      console.log('[webhook] tenant lookup', {
        phoneNumberId,
        found: Boolean(tenantRow),
        hasToken: Boolean(tenantRow?.accessTokenEnc),
        hasOwner: Boolean(tenantRow?.ownerUserId),
      });

      if (tenantRow?.accessTokenEnc) {
        let tenantToken: string;
        try {
          tenantToken = decrypt(tenantRow.accessTokenEnc);
        } catch {
          console.error(
            '[webhook] failed to decrypt tenant token, phone_number_id:',
            phoneNumberId
          );
          continue;
        }

        // owner_user_id scopes contacts/conversations, so it must never be
        // guessed. An earlier version assigned the first auth user to an
        // unowned tenant, which filed one tenant's conversations under an
        // unrelated account. An unowned tenant is a setup error: drop and log.
        const ownerUserId: string | null = tenantRow.ownerUserId;

        if (!ownerUserId) {
          console.error(
            '[webhook] no owner_user_id for tenant',
            tenantRow.tenantId,
            '— message dropped'
          );
          continue;
        }

        for (let i = 0; i < value.messages.length; i++) {
          await processMessage(
            value.messages[i],
            value.contacts[i] || value.contacts[0],
            ownerUserId,
            tenantToken,
            tenantRow.tenantId,
            phoneNumberId
          );
        }
        continue;
      }

      // ── Single-tenant fallback: whatsapp_config ──────────────────────────
      // Find user's config by phone_number_id. `.single()` returns
      // PGRST116 for both 0 rows AND ≥2 rows — distinguish them so
      // operators see the real cause in logs. ≥2 rows shouldn't happen
      // post-migration 013 (UNIQUE constraint), but a row created
      // before the constraint, or a race, would still surface here.
      const { data: configRows, error: configError } = await supabaseAdmin()
        .from('whatsapp_config')
        .select('*')
        .eq('phone_number_id', phoneNumberId);

      if (configError) {
        // 42P01 = table doesn't exist (no whatsapp_config in this install)
        if ((configError as { code?: string }).code !== '42P01') {
          console.error(
            'Error fetching whatsapp_config for phone_number_id:',
            phoneNumberId,
            configError
          );
        }
        continue;
      }

      if (!configRows || configRows.length === 0) {
        console.error('No config found for phone_number_id:', phoneNumberId);
        continue;
      }

      if (configRows.length > 1) {
        console.error(
          `Multiple configs (${configRows.length}) found for phone_number_id:`,
          phoneNumberId,
          '— inbound message dropped. Resolve duplicates so each number maps to a single user.',
          'Owners:',
          configRows.map((r: { user_id: string }) => r.user_id)
        );
        continue;
      }

      const config = configRows[0];

      const decryptedAccessToken = decrypt(config.access_token);

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i];
        const contact = value.contacts[i] || value.contacts[0];

        await processMessage(
          message,
          contact,
          config.user_id,
          decryptedAccessToken,
          config.tenant_id ?? undefined
        );
      }
    }
  }
}

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once Meta has
// delivered or the user has read or replied, a later "failed" status
// event is a bug in Meta's pipeline or a spoof attempt and must be
// ignored.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const;

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s);
  return idx < 0 ? -1 : idx;
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent';
  }
  if (current === 'failed') {
    return false; // failed is terminal
  }
  const ci = ladderLevel(current);
  const ii = ladderLevel(incoming);
  if (ii < 0) return false; // unknown incoming status
  if (ci < 0) return true; // unknown current — accept anything on the ladder
  return ii > ci;
}

async function handleStatusUpdate(status: {
  id: string;
  status: string;
  timestamp: string;
  recipient_id: string;
}) {
  // 1) Mirror onto messages (legacy behavior) — Meta's status values
  //    already match the CHECK constraint on messages.status.
  const { error: msgErr } = await supabaseAdmin()
    .from('messages')
    .update({ status: status.status })
    .eq('message_id', status.id);

  if (msgErr) {
    console.error('Error updating message status:', msgErr);
  }

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString();

  const { data: recipient, error: recFetchErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status')
    .eq('whatsapp_message_id', status.id)
    .maybeSingle();

  if (recFetchErr) {
    console.error('Error fetching broadcast recipient:', recFetchErr);
    return;
  }
  if (!recipient) return; // message wasn't part of a broadcast — fine

  // Guard transitions — forward-only on the success ladder, and
  // `failed` only from pre-delivered states.
  if (!isValidStatusTransition(recipient.status, status.status)) return;

  const update: Record<string, unknown> = { status: status.status };
  if (status.status === 'sent' && !('sent_at' in update))
    update.sent_at = tsIso;
  if (status.status === 'delivered') update.delivered_at = tsIso;
  if (status.status === 'read') update.read_at = tsIso;
  if (status.status === 'failed') {
    const statusWithErr = status as unknown as {
      errors?: Array<{ code?: number; title?: string; message?: string }>;
    };
    const errObj = statusWithErr.errors?.[0];
    if (errObj) {
      const codeStr = errObj.code ? `(#${errObj.code}) ` : '';
      const msgStr =
        errObj.message || errObj.title || 'Delivery failed on Meta network';
      update.error_message = `${codeStr}${msgStr}`;
    } else {
      update.error_message = 'Delivery failed on Meta network';
    }
  }

  const { error: recUpdateErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .update(update)
    .eq('id', recipient.id);

  if (recUpdateErr) {
    console.error('Error updating broadcast recipient status:', recUpdateErr);
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(userId: string, contactId: string) {
  try {
    // Most recent outbound broadcast that hasn't been replied to yet.
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(user_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.user_id', userId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1);

    if (error || !recs || recs.length === 0) return;

    const row = recs[0];
    const { error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id);

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr);
    }
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err);
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle();
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message);
    return null;
  }
  return data?.id ?? null;
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction;
  if (!reaction?.message_id) return;

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  );
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    );
    return;
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId);
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message);
    }
    return;
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    );
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message);
  }
}

async function processMessage(
  message: WhatsAppMessage,
  // Meta omits `profile` for some senders, so the name can be missing.
  contact: { profile?: { name?: string }; wa_id: string },
  userId: string,
  accessToken: string,
  tenantId?: string,
  /** The tenant number the customer wrote to (tenants can have several). */
  receivingNumberId?: string
) {
  // A message written in a WhatsApp group goes to that group's conversation
  // in the inbox. None of the one-to-one handling applies to it: no flows,
  // AI, automations or away message, which would answer the whole group.
  if (message.group_id) {
    if (message.type === 'reaction' || !tenantId) return;
    const parsed = await parseMessageContent(message, accessToken);
    const outcome = await recordGroupMessage(supabaseAdmin(), {
      tenantId,
      ownerUserId: userId,
      waGroupId: message.group_id,
      messageId: message.id,
      sender: {
        name: contact.profile?.name,
        waId: message.from || contact.wa_id,
      },
      content: {
        text: parsed.contentText,
        mediaUrl: parsed.mediaUrl,
        mediaType: parsed.mediaType,
      },
    });
    console.log('[webhook] group message', outcome);
    return;
  }

  const senderPhone = normalizePhone(message.from);
  const contactName = contact.profile?.name ?? message.from;

  // Find or create contact
  const contactOutcome = await findOrCreateContact(
    userId,
    senderPhone,
    contactName,
    tenantId
  );
  if (!contactOutcome) return;
  const contactRecord = contactOutcome.contact;

  // Find or create conversation
  const conversation = await findOrCreateConversation(
    userId,
    contactRecord.id,
    tenantId,
    receivingNumberId
  );
  if (!conversation) return;

  // Click-to-WhatsApp ad attribution (never throws; first touch wins).
  if (message.referral)
    await persistAdReferral({
      db: supabaseAdmin(),
      userId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      rawReferral: message.referral,
    });

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id);
    return;
  }

  // Parse message content based on type
  const { contentText, mediaUrl, mediaType, interactiveReplyId } =
    await parseMessageContent(message, accessToken);

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null;
  if (message.context?.id) {
    replyToInternalId = await lookupInternalIdByMetaId(
      message.context.id,
      conversation.id
    );
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      );
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, template_name, message_id, status, created_at
  // `mediaType` is intentionally unused — the schema has no media_type
  // column; the MIME type is only used to construct the proxy URL during
  // parseMessageContent. Silence the unused-var warning:
  void mediaType;

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text',
    'image',
    'document',
    'audio',
    'video',
    'location',
    'template',
    'interactive',
  ]);
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image' // stickers are images
      : 'text'; // reaction, unknown → text fallback

  // Determine whether this is the contact's very first inbound message
  // BEFORE we insert, so the count is accurate. Covers the case where
  // the contact row already exists (manual add / CSV import) but they've
  // never messaged us before — which new_contact_created wouldn't catch.
  const { count: priorCustomerMsgCount } = await supabaseAdmin()
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer');
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0;

  const { error: msgError } = await supabaseAdmin()
    .from('messages')
    .insert({
      conversation_id: conversation.id,
      sender_type: 'customer',
      content_type: contentType,
      content_text: contentText,
      media_url: mediaUrl,
      message_id: message.id,
      status: 'delivered',
      created_at: new Date(parseInt(message.timestamp) * 1000).toISOString(),
      reply_to_message_id: replyToInternalId,
      // Only populated for content_type='interactive'. Migration 010 added
      // the column; null for every other content_type so existing inserts
      // behave identically.
      interactive_reply_id: interactiveReplyId,
    });

  if (msgError) {
    console.error('Error inserting message:', msgError);
    return;
  }

  // Update conversation
  const { error: convError } = await supabaseAdmin()
    .from('conversations')
    .update({
      last_message_text: contentText || `[${message.type}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id);

  if (convError) {
    console.error('Error updating conversation:', convError);
  }

  // Outbound webhooks: tell the tenant's own systems. Fire and forget, after
  // the message is saved, so it can never delay or fail the customer's message.
  if (tenantId) {
    const webhookContact = {
      id: contactRecord.id,
      name: contactRecord.name ?? null,
      phone: contactRecord.phone,
    };
    if (contactOutcome.wasCreated) {
      emitWebhookEvent(supabaseAdmin(), {
        tenantId,
        type: 'contact.created',
        data: { contact: webhookContact },
      });
    }
    emitWebhookEvent(supabaseAdmin(), {
      tenantId,
      type: 'message.received',
      data: {
        conversationId: conversation.id,
        contact: webhookContact,
        phoneNumberId: receivingNumberId ?? null,
        message: {
          id: message.id,
          type: contentType,
          text: contentText,
          media: mediaUrl ? { type: mediaType } : null,
          interactiveReplyId,
          receivedAt: new Date(
            parseInt(message.timestamp) * 1000
          ).toISOString(),
        },
      },
    });
  }

  // STOP / START: opt the contact out of (or back into) marketing messages.
  // Only plain text counts, so a flow button that happens to be titled "Stop"
  // is not an unsubscribe. A consent keyword is not a question for a bot, so
  // flows and automations do not see it.
  const consentResult = await handleConsentKeyword({
    db: supabaseAdmin(),
    contactId: contactRecord.id,
    contactPhone: contactRecord.phone,
    conversationId: conversation.id,
    text: message.type === 'text' ? contentText : null,
    accessToken,
    phoneNumberId: receivingNumberId ?? null,
  });
  if (consentResult.handled) return;

  // A CSAT rating (csat_1..csat_5) is an answer to our survey, not a message
  // for flows or automations.
  if (
    await recordCsatReply(supabaseAdmin(), {
      conversationId: conversation.id,
      replyId: interactiveReplyId,
    })
  )
    return;

  // Meta could not relay this message, so there is nothing for flows, AI or
  // automations to read. Ask the customer to resend, at most once a day.
  if (message.type === 'unsupported') {
    const alreadyAsked = await unsupportedReplySentRecently(
      supabaseAdmin(),
      conversation.id
    );
    if (!alreadyAsked) {
      await engineSendText({
        userId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        text: UNSUPPORTED_AUTO_REPLY,
      }).catch((err) =>
        console.error('[webhook] unsupported-message reply failed:', err)
      );
    }
    return;
  }

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(userId, contactRecord.id);

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  // A message from a tour page's WhatsApp button names the tour, so the AI
  // (which can look that tour up) answers it instead of a fixed menu. Only
  // when the AI is ready; otherwise the flows keep handling it.
  // Chats the business started, and partners such as DMCs, never get the
  // customer defaults (bot menu asking which tour to travel on, welcome
  // automations, away message): they get a thank-you or a reply that fits.
  const outreach = tenantId
    ? await detectOutreach(supabaseAdmin(), {
        userId,
        contactId: contactRecord.id,
        conversationId: conversation.id,
      })
    : null;
  const tourEnquiryForAi =
    !outreach &&
    !!tenantId &&
    !interactiveReplyId &&
    !!parseTourEnquiry(contentText ?? message.text?.body) &&
    (await isAiReady(supabaseAdmin(), tenantId));
  const flowResult =
    tourEnquiryForAi || outreach
      ? { consumed: false }
      : await dispatchInboundToFlows({
          userId,
          contactId: contactRecord.id,
          conversationId: conversation.id,
          message: interactiveReplyId
            ? {
                kind: 'interactive_reply',
                reply_id: interactiveReplyId,
                reply_title: contentText ?? '',
                meta_message_id: message.id,
              }
            : {
                kind: 'text',
                text: contentText ?? message.text?.body ?? '',
                meta_message_id: message.id,
              },
          isFirstInboundMessage,
        });
  const flowConsumed = flowResult.consumed;

  // AI agent: when no bot flow took the message and the tenant switched the
  // AI on, it answers from the tenant's own information or hands the chat to
  // a human. Never throws, and does nothing for tenants without it.
  let aiHandled = false;
  if (tenantId && !flowConsumed) {
    const aiOutcome = await runAiAgent({
      db: supabaseAdmin(),
      tenantId,
      userId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      inboundText: message.type === 'text' ? contentText : null,
      inboundAudio:
        message.type === 'audio' && message.audio?.id
          ? {
              mediaId: message.audio.id,
              mimeType: message.audio.mime_type ?? null,
              accessToken,
            }
          : null,
      inboundMessageId: message.id,
      outreach: !!outreach,
    });
    aiHandled = aiOutcome !== 'skipped';
  }

  // Outreach chat the AI could not answer (AI off, not set up or at its limit):
  // one plain thank-you, at most once a day, instead of any default reply.
  if (outreach && !aiHandled) {
    const alreadyThanked = await thankYouSentRecently(
      supabaseAdmin(),
      conversation.id
    );
    if (!alreadyThanked) {
      await engineSendText({
        userId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        text: THANK_YOU_REPLY,
      }).catch((err) => console.error('[outreach] thank-you failed:', err));
      aiHandled = true;
    }
  }

  // Tenant rules: auto-assign a new chat to a team member, and send the away
  // message outside business hours. Off unless the tenant enabled them, and
  // the helper never throws, so it cannot hold up the customer's message.
  if (tenantId) {
    await applyInboundRules({
      db: supabaseAdmin(),
      tenantId,
      conversation: {
        id: conversation.id,
        assigned_agent_id: conversation.assigned_agent_id,
        away_sent_at: conversation.away_sent_at,
      },
      contactPhone: contactRecord.phone,
      accessToken,
      phoneNumberId: receivingNumberId ?? null,
      suppressAway: flowConsumed || aiHandled || !!outreach,
    });
  }

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const inboundText = contentText ?? message.text?.body ?? '';
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
  )[] = [];
  // Content-level triggers are suppressed when a flow consumed the
  // message — see the comment block above.
  if (!flowConsumed && !aiHandled && !outreach) {
    automationTriggers.push('new_message_received', 'keyword_match');
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  // None of them fire for outreach chats: those are usually the welcome replies.
  if (contactOutcome.wasCreated && !outreach)
    automationTriggers.unshift('new_contact_created');
  if (isFirstInboundMessage && !outreach)
    automationTriggers.unshift('first_inbound_message');
  for (const triggerType of automationTriggers) {
    runAutomationsForTrigger({
      userId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err));
  }
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string
): Promise<{
  contentText: string | null;
  mediaUrl: string | null;
  mediaType: string | null;
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null;
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  const verifyAndBuildUrl = async (mediaId: string): Promise<string | null> => {
    try {
      await getMediaUrl({ mediaId, accessToken });
      return `/api/whatsapp/media/${mediaId}`;
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      );
      return null;
    }
  };

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
  };

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null };

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        };
      }
      return empty;

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        };
      }
      return empty;

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          contentText:
            message.document.caption || message.document.filename || null,
          mediaUrl: await verifyAndBuildUrl(message.document.id),
          mediaType: message.document.mime_type,
        };
      }
      return empty;

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        };
      }
      return empty;

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        };
      }
      return empty;

    case 'location':
      if (message.location) {
        const loc = message.location;
        const locationText = [
          loc.name,
          loc.address,
          `${loc.latitude},${loc.longitude}`,
        ]
          .filter(Boolean)
          .join(' - ');
        return { ...empty, contentText: locationText };
      }
      return empty;

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null };

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply;
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        };
      }
      return { ...empty, contentText: '[Interactive reply]' };
    }

    case 'button':
      // Customer tapped a quick-reply button on one of our templates.
      return {
        ...empty,
        contentText:
          message.button?.text || message.button?.payload || '[Button reply]',
        interactiveReplyId: message.button?.payload ?? null,
      };

    case 'contacts': {
      const names = (message.contacts ?? [])
        .map((c) => c.name?.formatted_name)
        .filter(Boolean)
        .join(', ');
      return {
        ...empty,
        contentText: `[Shared contact${names ? `: ${names}` : ''}]`,
      };
    }

    case 'unsupported':
      // Meta sends this (error 131051) for things the Cloud API cannot
      // relay: polls, view-once media, some forwarded/ephemeral content.
      console.warn(
        '[webhook] unsupported inbound message',
        message.id,
        JSON.stringify(message.errors ?? [])
      );
      return {
        ...empty,
        contentText: buildUnsupportedText(message.errors),
      };

    default:
      return {
        ...empty,
        contentText: `[Unsupported message type: ${message.type}]`,
      };
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any;

interface ContactOutcome {
  contact: ContactRow;
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean;
}

async function findOrCreateContact(
  userId: string,
  phone: string,
  name: string,
  tenantId?: string
): Promise<ContactOutcome | null> {
  // Scope lookup to tenant when available, otherwise by user
  const query = supabaseAdmin()
    .from('contacts')
    .select('*')
    .eq('user_id', userId);
  if (tenantId) query.eq('tenant_id', tenantId);

  const { data: contacts, error: contactsError } = await query;

  if (contactsError) {
    console.error('Error fetching contacts:', contactsError);
    return null;
  }

  // Use phonesMatch for flexible matching
  const existingContact = contacts?.find(
    (c: ContactRow) =>
      !isGroupContactPhone(c.phone) && phonesMatch(c.phone, phone)
  );

  if (existingContact) {
    // Update name if it changed
    if (name && name !== existingContact.name) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id);
    }
    return { contact: existingContact, wasCreated: false };
  }

  // Create new contact — tag with tenant_id when available
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      user_id: userId,
      phone,
      name: name || phone,
      ...(tenantId ? { tenant_id: tenantId } : {}),
    })
    .select()
    .single();

  if (createError) {
    console.error('Error creating contact:', createError);
    return null;
  }

  return { contact: newContact, wasCreated: true };
}

// Postgres "undefined_column": conversations.phone_number_id is added by
// migration 028. Until it is applied, fall back to one conversation per
// contact so inbound messages are never dropped.
const UNDEFINED_COLUMN = '42703';

function conversationQuery(
  userId: string,
  contactId: string,
  tenantId?: string
) {
  const query = supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('user_id', userId)
    .eq('contact_id', contactId);
  if (tenantId) query.eq('tenant_id', tenantId);
  return query;
}

async function findOrCreateConversation(
  userId: string,
  contactId: string,
  tenantId?: string,
  receivingNumberId?: string
) {
  // A tenant can have several numbers, so a contact has one conversation per
  // number: replies must leave from the number the customer wrote to, and
  // WhatsApp's 24-hour window is per number pair.
  const numberScoped = Boolean(tenantId && receivingNumberId);

  if (numberScoped) {
    const { data: onNumber, error: numberError } = await conversationQuery(
      userId,
      contactId,
      tenantId
    )
      .eq('phone_number_id', receivingNumberId)
      .maybeSingle();

    if (numberError?.code === UNDEFINED_COLUMN) {
      return findOrCreateConversation(userId, contactId, tenantId);
    }
    if (!numberError && onNumber) return onNumber;

    // An older conversation that never recorded its number belongs to this one.
    const { data: unassigned } = await conversationQuery(
      userId,
      contactId,
      tenantId
    )
      .is('phone_number_id', null)
      .maybeSingle();
    if (unassigned) {
      await supabaseAdmin()
        .from('conversations')
        .update({ phone_number_id: receivingNumberId })
        .eq('id', unassigned.id);
      return { ...unassigned, phone_number_id: receivingNumberId };
    }
  } else {
    // Look for existing conversation
    const { data: existing, error: findError } = await conversationQuery(
      userId,
      contactId,
      tenantId
    ).maybeSingle();

    if (!findError && existing) {
      return existing;
    }
  }

  // Create new conversation — tag with tenant_id (and number) when available
  const insertRow = {
    user_id: userId,
    contact_id: contactId,
    ...(tenantId ? { tenant_id: tenantId } : {}),
  };
  let { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      ...insertRow,
      ...(numberScoped ? { phone_number_id: receivingNumberId } : {}),
    })
    .select()
    .single();

  if (createError?.code === UNDEFINED_COLUMN && numberScoped) {
    ({ data: newConv, error: createError } = await supabaseAdmin()
      .from('conversations')
      .insert(insertRow)
      .select()
      .single());
  }

  if (createError) {
    console.error('Error creating conversation:', createError);
    return null;
  }

  return newConv;
}
