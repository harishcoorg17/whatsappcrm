import { describe, it, expect } from 'vitest';
import {
  buildAgentTemplateParams,
  buildAssignmentTemplateParams,
  buildAssignmentText,
  chooseAssignmentChannel,
  describeAssignmentNotice,
  isInServiceWindow,
  normalizeAgentPhone,
  summarizeRequest,
} from './assignment-message';

const NOW = new Date('2027-01-10T12:00:00Z');

describe('normalizeAgentPhone', () => {
  it('keeps digits and a leading +', () => {
    expect(normalizeAgentPhone(' +91 98765-43210 ')).toBe('+919876543210');
    expect(normalizeAgentPhone('098765 43210')).toBe('09876543210');
  });
  it('refuses blanks and numbers that cannot be real', () => {
    expect(normalizeAgentPhone('')).toBeNull();
    expect(normalizeAgentPhone(null)).toBeNull();
    expect(normalizeAgentPhone('12345')).toBeNull();
    expect(normalizeAgentPhone('1234567890123456')).toBeNull();
  });
});

describe('assignment text', () => {
  it('greets by first name and gives the agent and their number', () => {
    const text = buildAssignmentText({ customerName: 'Jerry Rodriguez', agentName: 'Asha', agentPhone: '+919876543210' });
    expect(text).toContain('Hi Jerry,');
    expect(text).toContain('Asha from Amstago');
    expect(text).toContain('+919876543210');
  });
  it('still reads well without a customer name', () => {
    expect(buildAssignmentText({ customerName: null, agentName: 'Asha', agentPhone: '+919876543210' })).toContain('Hi there,');
  });
  it('fills the template variables in order', () => {
    expect(buildAssignmentTemplateParams({ customerName: 'Jerry R', agentName: 'Asha', agentPhone: '+919876543210' })).toEqual(['Jerry', 'Asha', '+919876543210']);
  });
});

describe('service window', () => {
  it('allows free text within 24 hours of the customer last writing', () => {
    expect(isInServiceWindow('2027-01-09T13:00:00Z', NOW)).toBe(true);
    expect(chooseAssignmentChannel('2027-01-09T13:00:00Z', NOW)).toBe('text');
  });
  it('needs the template after 24 hours, or when the customer never wrote', () => {
    expect(isInServiceWindow('2027-01-09T11:00:00Z', NOW)).toBe(false);
    expect(chooseAssignmentChannel('2027-01-09T11:00:00Z', NOW)).toBe('template');
    expect(chooseAssignmentChannel(null, NOW)).toBe('template');
    expect(chooseAssignmentChannel('not a date', NOW)).toBe('template');
  });
});

describe('describeAssignmentNotice', () => {
  it('reports success when the customer was messaged', () => {
    expect(describeAssignmentNotice('sent_text', 'Asha')).toMatchObject({ ok: true });
    expect(describeAssignmentNotice('sent_template', 'Asha')).toMatchObject({ ok: true });
  });
  it('explains why the customer was not messaged', () => {
    expect(describeAssignmentNotice('no_phone', 'Asha').text).toMatch(/no phone number/);
    expect(describeAssignmentNotice('no_template', 'Asha').text).toMatch(/agent_assigned/);
    expect(describeAssignmentNotice('failed', 'Asha')).toMatchObject({ ok: false });
  });
});

describe('summarizeRequest', () => {
  it('joins the deal, its notes and the last customer messages into one line', () => {
    const text = summarizeRequest({
      dealTitle: 'Kerala 5 nights',
      dealNotes: 'Family of 4\nJune',
      customerMessages: ['hi', 'Need houseboat', 'Budget 80k', 'Flights too', 'Any discount?'],
    });
    expect(text).toBe('Kerala 5 nights | Family of 4 June | Customer wrote: Budget 80k / Flights too / Any discount?');
    expect(text).not.toMatch(/\n/);
  });
  it('says so when nothing is known', () => {
    expect(summarizeRequest({ customerMessages: [null, '  '] })).toMatch(/No details shared yet/);
  });
  it('keeps it short enough for a template variable', () => {
    const text = summarizeRequest({ customerMessages: ['x'.repeat(2000)] });
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text.endsWith('…')).toBe(true);
  });
});

describe('buildAgentTemplateParams', () => {
  it('gives the agent first name, customer name, customer phone and request', () => {
    expect(
      buildAgentTemplateParams({ agentName: 'Asha Rao', customerName: 'Jerry Lee', customerPhone: '+919876543210', request: 'Kerala' }),
    ).toEqual(['Asha', 'Jerry Lee', '+919876543210', 'Kerala']);
  });
  it('falls back for missing names and request, and strips line breaks', () => {
    expect(
      buildAgentTemplateParams({ agentName: '', customerName: null, customerPhone: '+911234567890', request: ' \n ' }),
    ).toEqual(['there', 'Customer', '+911234567890', 'No details shared yet. Open the chat to see more.']);
  });
});

describe('describeAssignmentNotice with the agent message', () => {
  it('stays successful when the agent was messaged', () => {
    expect(describeAssignmentNotice('sent_text', 'Asha', 'sent')).toMatchObject({ ok: true });
  });
  it('warns, and says why, when the agent was not messaged', () => {
    const noPhone = describeAssignmentNotice('sent_text', 'Asha', 'no_phone');
    expect(noPhone.ok).toBe(false);
    expect(noPhone.text).toMatch(/Asha was not messaged because they have no phone number/);
    expect(describeAssignmentNotice('sent_text', 'Asha', 'no_template').text).toMatch(/agent_new_assignment/);
    expect(describeAssignmentNotice(null, 'Asha', 'failed').ok).toBe(false);
  });
});
