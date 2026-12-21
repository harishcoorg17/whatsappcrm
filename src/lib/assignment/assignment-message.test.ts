import { describe, it, expect } from 'vitest';
import {
  buildAssignmentTemplateParams,
  buildAssignmentText,
  chooseAssignmentChannel,
  describeAssignmentNotice,
  isInServiceWindow,
  normalizeAgentPhone,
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
