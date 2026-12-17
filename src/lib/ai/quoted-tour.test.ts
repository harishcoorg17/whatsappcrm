import { describe, expect, it } from 'vitest';
import type { CustomerContext, QuoteContext } from '@/lib/flows/customer-context';
import {
  buildQuoteQuestion,
  quoteKnowledge,
  quotedTourFromContext,
  quoteStageText,
} from './quoted-tour';

const QUOTE: QuoteContext = {
  reference: 'Q-ABC12345',
  stage: 'requested',
  tourTitle: 'The Kerala Odyssey',
  tourSlug: 'the-kerala-odyssey',
  quotePath: null,
  paymentKind: null,
  amountDue: null,
  dueDate: null,
};

const CONTEXT: CustomerContext = {
  customer: { id: 'u1', name: 'Asha Rao', firstName: 'Asha' },
  bookingCount: 0,
  primary: null,
  bookings: [],
  quotes: [{ ...QUOTE, reference: 'Q-GOA', tourSlug: 'goa' }, QUOTE],
};

describe('quoteStageText', () => {
  it.each([
    ['requested', {}, "we're preparing your quote"],
    ['quote_ready', {}, 'your quote is ready'],
    ['quote_expired', {}, 'your last quote has expired'],
    ['approved', {}, "you've approved the quote, and we'll share the payment link shortly"],
    ['confirmed', {}, 'your trip is confirmed and fully paid'],
    [
      'payment_due',
      { paymentKind: 'advance', amountDue: 20000, dueDate: '2027-01-05' },
      'the advance of ₹20,000 is due by 5 Jan 2027',
    ],
    ['payment_due', { paymentKind: 'balance' }, 'the balance is due'],
  ])('describes %s', (stage, extra, text) => {
    expect(quoteStageText({ ...QUOTE, stage, ...extra } as QuoteContext)).toBe(text);
  });
});

describe('buildQuoteQuestion', () => {
  it('names the tour, reference and stage, and asks update or tour info', () => {
    const text = buildQuoteQuestion({
      enquiryTitle: 'The Kerala Odyssey',
      quotedTour: { firstName: 'Asha', quote: QUOTE },
    });
    expect(text).toContain(
      "Hi Asha! I can see your quote request for The Kerala Odyssey (ref Q-ABC12345): we're preparing your quote."
    );
    expect(text).toContain(
      'Would you like an update on your quote, or more information about The Kerala Odyssey?'
    );
  });

  it('never claims a quote it could not find', () => {
    const text = buildQuoteQuestion({
      enquiryTitle: 'The Kerala Odyssey',
      quotedTour: { firstName: null, quote: null },
    });
    expect(text).toContain("couldn't find a quote request for this tour");
    expect(text).not.toContain('ref ');
  });
});

describe('quoteKnowledge', () => {
  it('gives the AI the stage and the quote link on our site', () => {
    const text = quoteKnowledge({
      enquiryTitle: 'The Kerala Odyssey',
      quotedTour: {
        firstName: 'Asha',
        quote: { ...QUOTE, stage: 'quote_ready', quotePath: '/quote/tok123' },
      },
    });
    expect(text).toContain('Quote reference: Q-ABC12345');
    expect(text).toContain('Where it stands: your quote is ready');
    expect(text).toContain('Their quote: https://amstago.com/quote/tok123');
    expect(text).toContain('never change, discount or confirm a price');
  });

  it('tells the AI not to confirm a quote that was not found', () => {
    const text = quoteKnowledge({
      enquiryTitle: 'The Kerala Odyssey',
      quotedTour: { firstName: null, quote: null },
    });
    expect(text).toContain('Never confirm or describe a quote');
  });
});

describe('quotedTourFromContext', () => {
  it('picks the quote for the page tour', () => {
    expect(quotedTourFromContext(CONTEXT, 'the-kerala-odyssey')).toEqual({
      firstName: 'Asha',
      quote: QUOTE,
    });
  });

  it('has no quote when the number is unknown', () => {
    expect(quotedTourFromContext(null, 'the-kerala-odyssey')).toEqual({
      firstName: null,
      quote: null,
    });
  });
});
