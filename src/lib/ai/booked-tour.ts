/**
 * A traveller who has booked a tour taps WhatsApp on that tour's page. The
 * site pre-fills "I've booked <tour> and have a question about my trip", so
 * we know which tour they mean. Before answering anything we:
 *
 *   1. check that this WhatsApp number really has a booking for that tour
 *      (the backend's customer lookup, matched by phone, never by what the
 *      message claims);
 *   2. ask, without the model, whether they want more information about
 *      that booked tour, naming it;
 *   3. on later messages, give the AI the booking (and the tour details it
 *      already gets), so a "yes" is answered about that trip.
 *
 * The text builders are pure; only `loadContactCustomer` touches the network.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  fetchCustomerContext,
  findBookingForTour,
  formatTripDates,
  paymentText,
  statusText,
  type BookingContext,
  type CustomerContext,
} from '@/lib/flows/customer-context';
import { loadTenantApiConfig, publicHostGuard } from '@/lib/flows/tenant-api';

export interface BookedTour {
  /** The customer's first name, when the backend knows this number. */
  firstName: string | null;
  /** Their booking for the tour, or null when none was found on this number. */
  booking: BookingContext | null;
}

const tourName = (enquiryTitle: string, booking: BookingContext | null) =>
  booking?.tourTitle ?? enquiryTitle;

/** The confirmation question sent straight after the site's "I've booked" message. */
export function buildBookedTourQuestion(input: {
  enquiryTitle: string;
  bookedTour: BookedTour;
}): string {
  const { booking, firstName } = input.bookedTour;
  const name = tourName(input.enquiryTitle, booking);
  const greeting = `Hi ${firstName ?? 'there'}!`;

  if (!booking) {
    return [
      `${greeting} Thanks for reaching out about ${name}.`,
      "I couldn't find a booking for this tour on this WhatsApp number, but I'm happy to help.",
      `Would you like more information about ${name}? Reply Yes or No.`,
    ].join('\n');
  }

  return [
    `${greeting} I can see your booking for ${name} (${formatTripDates(booking.startDate, booking.endDate)}, ref ${booking.reference}).`,
    `Would you like more information about ${name}? Reply Yes or No.`,
  ].join('\n');
}

/** What the AI is told about the booked tour on the messages that follow. */
export function bookedTourKnowledge(input: {
  enquiryTitle: string;
  bookedTour: BookedTour;
}): string {
  const { booking } = input.bookedTour;
  const name = tourName(input.enquiryTitle, booking);

  if (!booking) {
    return [
      `The customer opened this chat from the page of ${name} and said they booked it, but no booking for it was found on this WhatsApp number.`,
      `We asked whether they want more information about ${name}. If they say yes, answer from the tour details. If they say no, ask what else you can help with.`,
      'Never confirm or describe a booking for them. For anything about their booking or payment, hand off to a human.',
    ].join('\n');
  }

  return [
    `The customer opened this chat from the page of ${name}, and they have booked it:`,
    `- Booking reference: ${booking.reference}`,
    `- Status: ${statusText(booking.status)}`,
    `- Travel dates: ${formatTripDates(booking.startDate, booking.endDate)}`,
    `- Payment: ${paymentText(booking)}`,
    `We asked whether they want more information about their booked tour, ${name}.`,
    'If they say yes, answer their questions about this tour from the tour details and this booking, one topic at a time, and ask what they would like to know (for example the itinerary, what is included, or what to pack).',
    'If they say no, ask what else you can help with.',
    'Booking changes, cancellations, refunds and payment problems go to a human.',
  ].join('\n');
}

/** The customer's booking for a tour, matched by the contact's phone number. */
export function bookedTourFromContext(
  context: CustomerContext | null,
  tourSlug: string
): BookedTour {
  if (!context) return { firstName: null, booking: null };
  return {
    firstName: context.customer.firstName,
    booking: findBookingForTour(context, tourSlug),
  };
}

export interface BookedTourDeps {
  loadConfig: typeof loadTenantApiConfig;
  fetchContext: typeof fetchCustomerContext;
}

const DEFAULT_DEPS: BookedTourDeps = {
  loadConfig: loadTenantApiConfig,
  fetchContext: fetchCustomerContext,
};

/**
 * Who this contact is and what they have booked or asked a quote for, from
 * the backend's lookup by their phone number. Never throws: any failure is
 * null, so we never claim a booking or quote we could not check.
 */
export async function loadContactCustomer(params: {
  db: SupabaseClient;
  conversationId: string;
  contactId: string;
  deps?: BookedTourDeps;
}): Promise<CustomerContext | null> {
  const deps = params.deps ?? DEFAULT_DEPS;
  try {
    const { data: contact } = await params.db
      .from('contacts')
      .select('phone')
      .eq('id', params.contactId)
      .maybeSingle();
    const phone = (contact as { phone: string | null } | null)?.phone;
    if (!phone) return null;

    const api = await deps.loadConfig(params.db, params.conversationId);
    if (!api) return null;

    return await deps.fetchContext({ ...api, phone, hostGuard: publicHostGuard });
  } catch (error) {
    console.error(
      '[ai-agent] customer lookup failed:',
      error instanceof Error ? error.message : error
    );
    return null;
  }
}
