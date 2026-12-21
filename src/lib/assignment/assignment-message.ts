// What the customer is told when their chat is assigned to a team member. Pure, so every rule is tested.

/** Meta-approved template used outside the 24 hour window. Body variables: customer name, agent name, agent phone. */
export const ASSIGNMENT_TEMPLATE_NAME = 'agent_assigned';
export const ASSIGNMENT_TEMPLATE_LANGUAGE = 'en_US';

/** WhatsApp allows free text only this long after the customer last wrote. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

const PHONE_MIN_DIGITS = 8;
const PHONE_MAX_DIGITS = 15;
const FALLBACK_CUSTOMER_NAME = 'there';

export interface AssignmentDetails {
  customerName: string | null | undefined;
  agentName: string;
  agentPhone: string;
}

/** The number as customers should see it: digits with an optional leading +. Null when it cannot be a phone number. */
export function normalizeAgentPhone(raw: string | null | undefined): string | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const digits = text.replace(/\D/g, '');
  if (digits.length < PHONE_MIN_DIGITS || digits.length > PHONE_MAX_DIGITS) return null;
  return text.startsWith('+') ? `+${digits}` : digits;
}

const firstName = (name: string | null | undefined): string => (name ?? '').trim().split(/\s+/)[0] || FALLBACK_CUSTOMER_NAME;

export function buildAssignmentText({ customerName, agentName, agentPhone }: AssignmentDetails): string {
  return [
    `Hi ${firstName(customerName)}, ${agentName} from Amstago is now looking after your enquiry.`,
    `If you have any questions, you can call or message them directly on ${agentPhone}.`,
  ].join('\n');
}

/** Body variables {{1}} {{2}} {{3}} of the assignment template. */
export function buildAssignmentTemplateParams({ customerName, agentName, agentPhone }: AssignmentDetails): string[] {
  return [firstName(customerName), agentName, agentPhone];
}

/** True while free text may still be sent to the customer. */
export function isInServiceWindow(lastCustomerMessageAt: string | null | undefined, now: Date = new Date()): boolean {
  if (!lastCustomerMessageAt) return false;
  const at = new Date(lastCustomerMessageAt).getTime();
  return Number.isFinite(at) && now.getTime() - at < SERVICE_WINDOW_MS;
}

export type AssignmentChannel = 'text' | 'template';

/** Free text inside the window, the approved template outside it. */
export function chooseAssignmentChannel(lastCustomerMessageAt: string | null | undefined, now: Date = new Date()): AssignmentChannel {
  return isInServiceWindow(lastCustomerMessageAt, now) ? 'text' : 'template';
}

export type AssignmentNotice = 'sent_text' | 'sent_template' | 'no_phone' | 'no_template' | 'not_found' | 'failed';

/** What to tell the person who assigned the chat about the message to the customer. */
export function describeAssignmentNotice(notice: AssignmentNotice | null, agentName: string): { ok: boolean; text: string } {
  switch (notice) {
    case null:
      return { ok: true, text: 'Assignment saved' };
    case 'sent_text':
    case 'sent_template':
      return { ok: true, text: `Assigned to ${agentName}. The customer was sent their number.` };
    case 'no_phone':
      return { ok: false, text: `Assigned to ${agentName}, but they have no phone number set, so the customer was not told. Add it in Team.` };
    case 'no_template':
      return { ok: false, text: `Assigned to ${agentName}. The customer was not messaged: they last wrote over 24 hours ago and the "${ASSIGNMENT_TEMPLATE_NAME}" template is not approved yet.` };
    default:
      return { ok: false, text: `Assigned to ${agentName}, but the message to the customer could not be sent.` };
  }
}
