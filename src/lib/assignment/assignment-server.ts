import type { supabaseAdmin } from '@/lib/flows/admin-client';
import {
  engineSendTemplate,
  engineSendText,
} from '@/lib/automations/meta-send';
import { sendTemplateMessage } from '@/lib/whatsapp/meta-api';
import { loadCredentialsForConversation } from '@/lib/whatsapp/credentials';
import { isValidE164, sanitizePhoneForMeta } from '@/lib/whatsapp/phone-utils';
import {
  AGENT_TEMPLATE_LANGUAGE,
  AGENT_TEMPLATE_NAME,
  ASSIGNMENT_TEMPLATE_LANGUAGE,
  ASSIGNMENT_TEMPLATE_NAME,
  buildAgentTemplateParams,
  buildAssignmentTemplateParams,
  buildAssignmentText,
  chooseAssignmentChannel,
  normalizeAgentPhone,
  summarizeRequest,
  type AgentNotice,
  type AssignmentNotice,
} from './assignment-message';

export type { AgentNotice, AssignmentNotice };

type AdminClient = ReturnType<typeof supabaseAdmin>;

/** Whether this person may be assigned chats of the tenant: its owner or one of its members. */
export async function isTenantAgent(
  db: AdminClient,
  tenantId: string,
  userId: string
): Promise<boolean> {
  const [{ data: tenant }, { data: member }] = await Promise.all([
    db
      .from('crm_tenants')
      .select('owner_user_id')
      .eq('id', tenantId)
      .maybeSingle(),
    db
      .from('crm_tenant_members')
      .select('user_id')
      .eq('tenant_id', tenantId)
      .eq('user_id', userId)
      .maybeSingle(),
  ]);
  return tenant?.owner_user_id === userId || Boolean(member);
}

const MESSAGES_TO_READ = 6;

/**
 * Tells the new assignee about the customer and what they asked for, on their own WhatsApp.
 * Always the approved `agent_new_assignment` template: a team member has normally not written
 * to the business number in the last 24 hours. It goes straight to Meta, so it does not show up
 * in the customer's thread. Never throws.
 */
export async function notifyAgentOfAssignment(
  db: AdminClient,
  conversationId: string,
  agentUserId: string
): Promise<AgentNotice> {
  try {
    const [{ data: conv }, { data: agent }] = await Promise.all([
      db
        .from('conversations')
        .select('id, user_id, contact_id')
        .eq('id', conversationId)
        .maybeSingle(),
      db
        .from('profiles')
        .select('full_name, email, phone')
        .eq('user_id', agentUserId)
        .maybeSingle(),
    ]);
    if (!conv?.contact_id || !agent) return 'not_found';

    const agentPhone = sanitizePhoneForMeta(
      normalizeAgentPhone(agent.phone) ?? ''
    );
    if (!isValidE164(agentPhone)) return 'no_phone';

    const { data: template } = await db
      .from('message_templates')
      .select('id')
      .eq('user_id', conv.user_id)
      .eq('name', AGENT_TEMPLATE_NAME)
      .ilike('status', 'approved')
      .limit(1)
      .maybeSingle();
    if (!template) return 'no_template';

    const credentials = await loadCredentialsForConversation(
      db,
      conv.user_id,
      conversationId
    );
    if (!credentials) return 'failed';

    const [{ data: contact }, { data: deal }, { data: inbound }] =
      await Promise.all([
        db
          .from('contacts')
          .select('name, phone')
          .eq('id', conv.contact_id)
          .maybeSingle(),
        db
          .from('deals')
          .select('title, notes')
          .eq('contact_id', conv.contact_id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle(),
        db
          .from('messages')
          .select('content_text')
          .eq('conversation_id', conversationId)
          .eq('sender_type', 'customer')
          .not('content_text', 'is', null)
          .order('created_at', { ascending: false })
          .limit(MESSAGES_TO_READ),
      ]);

    const params = buildAgentTemplateParams({
      agentName: (agent.full_name || agent.email || '').trim(),
      customerName: contact?.name,
      customerPhone: contact?.phone
        ? `+${sanitizePhoneForMeta(contact.phone)}`
        : 'not available',
      request: summarizeRequest({
        dealTitle: deal?.title,
        dealNotes: deal?.notes,
        customerMessages: (inbound ?? []).map((m) => m.content_text).reverse(),
      }),
    });

    await sendTemplateMessage({
      phoneNumberId: credentials.phoneNumberId,
      accessToken: credentials.accessToken,
      to: agentPhone,
      templateName: AGENT_TEMPLATE_NAME,
      language: AGENT_TEMPLATE_LANGUAGE,
      params,
    });
    return 'sent';
  } catch (err) {
    console.error(
      '[assignment] agent message failed:',
      err instanceof Error ? err.message : err
    );
    return 'failed';
  }
}

/**
 * Tells the customer who now looks after their chat and the number to reach them on. Never throws.
 * Free text inside WhatsApp's 24 hour window, the approved `agent_assigned` template outside it.
 */
export async function notifyCustomerOfAssignment(
  db: AdminClient,
  conversationId: string,
  agentUserId: string
): Promise<AssignmentNotice> {
  try {
    const [{ data: conv }, { data: agent }] = await Promise.all([
      db
        .from('conversations')
        .select('id, user_id, contact_id')
        .eq('id', conversationId)
        .maybeSingle(),
      db
        .from('profiles')
        .select('full_name, email, phone')
        .eq('user_id', agentUserId)
        .maybeSingle(),
    ]);
    if (!conv?.contact_id || !agent) return 'not_found';

    const agentPhone = normalizeAgentPhone(agent.phone);
    if (!agentPhone) return 'no_phone';
    const agentName = (
      agent.full_name ||
      agent.email ||
      'Your travel expert'
    ).trim();

    const [{ data: contact }, { data: lastInbound }] = await Promise.all([
      db
        .from('contacts')
        .select('name')
        .eq('id', conv.contact_id)
        .maybeSingle(),
      db
        .from('messages')
        .select('created_at')
        .eq('conversation_id', conversationId)
        .eq('sender_type', 'customer')
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
    const details = { customerName: contact?.name, agentName, agentPhone };
    const base = {
      userId: conv.user_id,
      conversationId,
      contactId: conv.contact_id,
    };

    if (chooseAssignmentChannel(lastInbound?.created_at) === 'text') {
      await engineSendText({ ...base, text: buildAssignmentText(details) });
      return 'sent_text';
    }

    const { data: template } = await db
      .from('message_templates')
      .select('id')
      .eq('user_id', conv.user_id)
      .eq('name', ASSIGNMENT_TEMPLATE_NAME)
      .ilike('status', 'approved')
      .limit(1)
      .maybeSingle();
    if (!template) return 'no_template';
    await engineSendTemplate({
      ...base,
      templateName: ASSIGNMENT_TEMPLATE_NAME,
      language: ASSIGNMENT_TEMPLATE_LANGUAGE,
      params: buildAssignmentTemplateParams(details),
    });
    return 'sent_template';
  } catch (err) {
    console.error(
      '[assignment] customer message failed:',
      err instanceof Error ? err.message : err
    );
    return 'failed';
  }
}
