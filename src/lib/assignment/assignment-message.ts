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
export function normalizeAgentPhone(
  raw: string | null | undefined
): string | null {
  const text = (raw ?? '').trim();
  if (!text) return null;
  const digits = text.replace(/\D/g, '');
  if (digits.length < PHONE_MIN_DIGITS || digits.length > PHONE_MAX_DIGITS)
    return null;
  return text.startsWith('+') ? `+${digits}` : digits;
}

const firstName = (name: string | null | undefined): string =>
  (name ?? '').trim().split(/\s+/)[0] || FALLBACK_CUSTOMER_NAME;

export function buildAssignmentText({
  customerName,
  agentName,
  agentPhone,
}: AssignmentDetails): string {
  return [
    `Hi ${firstName(customerName)}, ${agentName} from Amstago is now looking after your enquiry.`,
    `If you have any questions, you can call or message them directly on ${agentPhone}.`,
  ].join('\n');
}

/** Body variables {{1}} {{2}} {{3}} of the assignment template. */
export function buildAssignmentTemplateParams({
  customerName,
  agentName,
  agentPhone,
}: AssignmentDetails): string[] {
  return [firstName(customerName), agentName, agentPhone];
}

/** True while free text may still be sent to the customer. */
export function isInServiceWindow(
  lastCustomerMessageAt: string | null | undefined,
  now: Date = new Date()
): boolean {
  if (!lastCustomerMessageAt) return false;
  const at = new Date(lastCustomerMessageAt).getTime();
  return Number.isFinite(at) && now.getTime() - at < SERVICE_WINDOW_MS;
}

export type AssignmentChannel = 'text' | 'template';

/** Free text inside the window, the approved template outside it. */
export function chooseAssignmentChannel(
  lastCustomerMessageAt: string | null | undefined,
  now: Date = new Date()
): AssignmentChannel {
  return isInServiceWindow(lastCustomerMessageAt, now) ? 'text' : 'template';
}

// ── What the assigned team member is told about the customer ────────────────

/** Meta-approved template for the agent. Body variables: agent first name, customer name, customer phone, request. */
export const AGENT_TEMPLATE_NAME = 'agent_new_assignment';
export const AGENT_TEMPLATE_LANGUAGE = 'en_US';

const REQUEST_MAX_CHARS = 400;
const REQUEST_RECENT_MESSAGES = 3;
const NO_REQUEST_TEXT = 'No details shared yet. Open the chat to see more.';
const FALLBACK_AGENT_NAME = 'there';

export interface AgentBriefDetails {
  agentName: string;
  customerName: string | null | undefined;
  customerPhone: string;
  /** What the customer asked for, already summarised. */
  request: string;
}

export interface RequestSources {
  dealTitle?: string | null;
  dealNotes?: string | null;
  /** The customer's own messages, oldest first. */
  customerMessages: ReadonlyArray<string | null | undefined>;
}

/** Template variables may not hold line breaks, tabs or long runs of spaces. */
export function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The request in one short line: the deal, its notes, then what the customer last wrote. */
export function summarizeRequest({
  dealTitle,
  dealNotes,
  customerMessages,
}: RequestSources): string {
  const recent = customerMessages
    .map((m) => singleLine(m ?? ''))
    .filter(Boolean)
    .slice(-REQUEST_RECENT_MESSAGES);
  const parts = [
    singleLine(dealTitle ?? ''),
    singleLine(dealNotes ?? ''),
    recent.length ? `Customer wrote: ${recent.join(' / ')}` : '',
  ].filter(Boolean);
  if (parts.length === 0) return NO_REQUEST_TEXT;
  const text = parts.join(' | ');
  return text.length > REQUEST_MAX_CHARS
    ? `${text.slice(0, REQUEST_MAX_CHARS - 1).trimEnd()}…`
    : text;
}

/** Body variables {{1}} to {{4}} of the agent template. */
export function buildAgentTemplateParams({
  agentName,
  customerName,
  customerPhone,
  request,
}: AgentBriefDetails): string[] {
  const agentFirst = singleLine(agentName).split(' ')[0] || FALLBACK_AGENT_NAME;
  return [
    agentFirst,
    singleLine(customerName ?? '') || 'Customer',
    customerPhone,
    singleLine(request) || NO_REQUEST_TEXT,
  ];
}

export type AgentNotice =
  | 'sent'
  | 'no_phone'
  | 'no_template'
  | 'not_found'
  | 'failed';

export type AssignmentNotice =
  | 'sent_text'
  | 'sent_template'
  | 'no_phone'
  | 'no_template'
  | 'not_found'
  | 'failed';

/** What to tell the person who assigned the chat about the message to the agent. Empty when it went out. */
export function describeAgentNotice(
  notice: AgentNotice | null | undefined,
  agentName: string
): string {
  switch (notice) {
    case 'sent':
    case null:
    case undefined:
      return '';
    case 'no_phone':
      return `${agentName} was not messaged because they have no phone number set.`;
    case 'no_template':
      return `${agentName} was not messaged because the "${AGENT_TEMPLATE_NAME}" template is not approved yet.`;
    default:
      return `${agentName} could not be messaged on WhatsApp.`;
  }
}

/** What to tell the person who assigned the chat about the messages to the customer and the agent. */
export function describeAssignmentNotice(
  notice: AssignmentNotice | null,
  agentName: string,
  agentNotice?: AgentNotice | null
): { ok: boolean; text: string } {
  const customer = describeCustomerNotice(notice, agentName);
  const agent = describeAgentNotice(agentNotice, agentName);
  return {
    ok: customer.ok && !agent,
    text: [customer.text, agent].filter(Boolean).join(' '),
  };
}

function describeCustomerNotice(
  notice: AssignmentNotice | null,
  agentName: string
): { ok: boolean; text: string } {
  switch (notice) {
    case null:
      return { ok: true, text: 'Assignment saved' };
    case 'sent_text':
    case 'sent_template':
      return {
        ok: true,
        text: `Assigned to ${agentName}. The customer was sent their number.`,
      };
    case 'no_phone':
      return {
        ok: false,
        text: `Assigned to ${agentName}, but they have no phone number set, so the customer was not told. Add it in Team.`,
      };
    case 'no_template':
      return {
        ok: false,
        text: `Assigned to ${agentName}. The customer was not messaged: they last wrote over 24 hours ago and the "${ASSIGNMENT_TEMPLATE_NAME}" template is not approved yet.`,
      };
    default:
      return {
        ok: false,
        text: `Assigned to ${agentName}, but the message to the customer could not be sent.`,
      };
  }
}
