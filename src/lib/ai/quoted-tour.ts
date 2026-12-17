/**
 * A traveller who asked for a quote taps WhatsApp on that tour's page. The
 * site pre-fills "I've requested a quote for <tour> and have a question about
 * it". As for a booked tour (booked-tour.ts), we:
 *
 *   1. find their quote request for that tour by their phone number (never
 *      trusting the reference typed in the message);
 *   2. ask, without the model, whether they want an update on the quote or
 *      more information about the tour, naming both;
 *   3. on later messages, give the AI the quote's real stage, so an update
 *      is honest and tour questions are answered from the tour details.
 */

import {
  findQuoteForTour,
  formatTripDates,
  rupees,
  type CustomerContext,
  type QuoteContext,
} from '@/lib/flows/customer-context';

const DEFAULT_SITE_URL = 'https://amstago.com';

export interface QuotedTour {
  firstName: string | null;
  /** Their quote request for the tour, or null when none was found on this number. */
  quote: QuoteContext | null;
}

export function quotedTourFromContext(
  context: CustomerContext | null,
  tourSlug: string
): QuotedTour {
  if (!context) return { firstName: null, quote: null };
  return {
    firstName: context.customer.firstName,
    quote: findQuoteForTour(context, tourSlug),
  };
}

const tourName = (enquiryTitle: string, quote: QuoteContext | null) =>
  quote?.tourTitle ?? enquiryTitle;

/** Where the quote stands, in a few plain words. */
export function quoteStageText(quote: QuoteContext): string {
  switch (quote.stage) {
    case 'requested':
      return "we're preparing your quote";
    case 'quote_ready':
      return 'your quote is ready';
    case 'quote_expired':
      return 'your last quote has expired';
    case 'approved':
      return "you've approved the quote, and we'll share the payment link shortly";
    case 'payment_due': {
      const what = quote.paymentKind === 'balance' ? 'balance' : 'advance';
      const amount = quote.amountDue !== null ? ` of ${rupees(quote.amountDue)}` : '';
      const by = quote.dueDate ? ` by ${formatTripDates(quote.dueDate, null)}` : '';
      return `the ${what}${amount} is due${by}`;
    }
    case 'confirmed':
      return 'your trip is confirmed and fully paid';
  }
}

/** The confirmation question sent straight after the site's "I've requested a quote" message. */
export function buildQuoteQuestion(input: {
  enquiryTitle: string;
  quotedTour: QuotedTour;
}): string {
  const { quote, firstName } = input.quotedTour;
  const name = tourName(input.enquiryTitle, quote);
  const greeting = `Hi ${firstName ?? 'there'}!`;

  if (!quote) {
    return [
      `${greeting} Thanks for reaching out about ${name}.`,
      "I couldn't find a quote request for this tour on this WhatsApp number, but I'm happy to help.",
      `Would you like more information about ${name}? Reply Yes or No.`,
    ].join('\n');
  }

  return [
    `${greeting} I can see your quote request for ${name} (ref ${quote.reference}): ${quoteStageText(quote)}.`,
    `Would you like an update on your quote, or more information about ${name}?`,
  ].join('\n');
}

/** What the AI is told about the quote on the messages that follow. */
export function quoteKnowledge(input: {
  enquiryTitle: string;
  quotedTour: QuotedTour;
  siteUrl?: string;
}): string {
  const { quote } = input.quotedTour;
  const name = tourName(input.enquiryTitle, quote);

  if (!quote) {
    return [
      `The customer opened this chat from the page of ${name} and said they requested a quote for it, but no quote request for it was found on this WhatsApp number.`,
      `We asked whether they want more information about ${name}. If they say yes, answer from the tour details. If they say no, ask what else you can help with.`,
      'Never confirm or describe a quote for them. For anything about a quote or payment, hand off to a human.',
    ].join('\n');
  }

  const site = (input.siteUrl ?? DEFAULT_SITE_URL).replace(/\/+$/, '');
  return [
    `The customer opened this chat from the page of ${name}, and they have requested a quote for it:`,
    `- Quote reference: ${quote.reference}`,
    `- Where it stands: ${quoteStageText(quote)}`,
    ...(quote.quotePath ? [`- Their quote: ${site}${quote.quotePath}`] : []),
    `We asked whether they want an update on their quote, or more information about ${name}.`,
    'If they want an update, tell them where it stands (and share their quote link if there is one). Never promise when a quote will arrive, and never change, discount or confirm a price.',
    'If they want information about the tour, answer from the tour details, one topic at a time, and ask what they would like to know.',
    'Changes to the quote, price questions, payments and cancellations go to a human.',
  ].join('\n');
}
