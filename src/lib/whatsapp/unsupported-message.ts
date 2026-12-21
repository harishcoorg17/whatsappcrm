/**
 * Meta's Cloud API cannot relay some customer messages (polls, view-once media,
 * some forwarded content) and sends `type: "unsupported"` with error 131051.
 * We store a readable placeholder that keeps Meta's error code and title (the
 * messages table has no column for them), show it as a notice in the inbox, and
 * reply once a day asking the customer to resend in a form we can receive.
 */

import type { supabaseAdmin } from '@/lib/flows/admin-client';

type AdminClient = ReturnType<typeof supabaseAdmin>;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Every stored placeholder starts with this, so the inbox can recognise it. */
export const UNSUPPORTED_PREFIX =
  '[Message type not supported by WhatsApp Business';

const UNSUPPORTED_SUFFIX =
  ' — ask the customer to resend as text, photo or voice note]';

/** The fixed reply to the customer. Sent at most once a day per conversation. */
export const UNSUPPORTED_AUTO_REPLY =
  "Sorry, we couldn't receive your last message because WhatsApp could not deliver that type of content to us. Could you please resend it as text, a photo or a voice note?";

export interface MetaMessageError {
  code?: number;
  title?: string;
  message?: string;
}

/** Placeholder text for the inbox, with Meta's error code and title when given. */
export function buildUnsupportedText(
  errors: readonly MetaMessageError[] | undefined
): string {
  const first = errors?.[0];
  const detail = [
    first?.code ? `Meta code ${first.code}` : '',
    first?.title ?? '',
  ]
    .filter(Boolean)
    .join(': ');
  return `${UNSUPPORTED_PREFIX}${detail ? ` (${detail})` : ''}${UNSUPPORTED_SUFFIX}`;
}

export function isUnsupportedText(text: string | null | undefined): boolean {
  return !!text && text.startsWith(UNSUPPORTED_PREFIX);
}

/** Pulls Meta's code and title back out of a stored placeholder, if it has them. */
export function parseUnsupportedText(text: string): { detail: string | null } {
  const match = text.slice(UNSUPPORTED_PREFIX.length).match(/^ \((.+?)\)/);
  return { detail: match ? match[1] : null };
}

/** True when the auto-reply already went out in this conversation within the last day. */
export async function unsupportedReplySentRecently(
  db: AdminClient,
  conversationId: string,
  now: Date = new Date()
): Promise<boolean> {
  const { data } = await db
    .from('messages')
    .select('id')
    .eq('conversation_id', conversationId)
    .eq('sender_type', 'bot')
    .eq('content_text', UNSUPPORTED_AUTO_REPLY)
    .gte('created_at', new Date(now.getTime() - DAY_MS).toISOString())
    .limit(1);
  return ((data ?? []) as unknown[]).length > 0;
}
