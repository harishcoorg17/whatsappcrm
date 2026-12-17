import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { BookingContext, CustomerContext } from '@/lib/flows/customer-context';
import {
  bookedTourFromContext,
  bookedTourKnowledge,
  buildBookedTourQuestion,
  loadContactCustomer,
  type BookedTourDeps,
} from './booked-tour';

const BOOKING: BookingContext = {
  reference: 'KER12345',
  status: 'confirmed',
  tourTitle: 'The Kerala Odyssey',
  tourSlug: 'the-kerala-odyssey',
  durationDays: 7,
  startDate: '2027-01-10',
  endDate: '2027-01-16',
  totalAmount: 50000,
  amountPaid: 20000,
  amountDue: 30000,
  paymentStatus: 'part_paid',
  isUpcoming: true,
};

const CONTEXT: CustomerContext = {
  customer: { id: 'u1', name: 'Asha Rao', firstName: 'Asha' },
  bookingCount: 2,
  primary: { ...BOOKING, reference: 'GOA00001', tourSlug: 'goa' },
  bookings: [{ ...BOOKING, reference: 'GOA00001', tourSlug: 'goa' }, BOOKING],
  quotes: [],
};

describe('buildBookedTourQuestion', () => {
  it('names the booked tour, its dates and reference, and asks Yes or No', () => {
    const text = buildBookedTourQuestion({
      enquiryTitle: 'The Kerala Odyssey',
      bookedTour: { firstName: 'Asha', booking: BOOKING },
    });
    expect(text).toContain('Hi Asha!');
    expect(text).toContain('your booking for The Kerala Odyssey (10–16 Jan 2027, ref KER12345)');
    expect(text).toContain('Would you like more information about The Kerala Odyssey? Reply Yes or No.');
  });

  it('never claims a booking it could not find', () => {
    const text = buildBookedTourQuestion({
      enquiryTitle: 'The Kerala Odyssey',
      bookedTour: { firstName: null, booking: null },
    });
    expect(text).toContain('Hi there!');
    expect(text).toContain("couldn't find a booking for this tour");
    expect(text).not.toContain('ref ');
    expect(text).toContain('Would you like more information about The Kerala Odyssey?');
  });
});

describe('bookedTourKnowledge', () => {
  it('gives the AI the booking and what to do on yes or no', () => {
    const text = bookedTourKnowledge({
      enquiryTitle: 'The Kerala Odyssey',
      bookedTour: { firstName: 'Asha', booking: BOOKING },
    });
    expect(text).toContain('Booking reference: KER12345');
    expect(text).toContain('Status: confirmed');
    expect(text).toContain('₹30,000 is still due');
    expect(text).toContain('If they say yes');
    expect(text).toContain('If they say no');
  });

  it('tells the AI not to confirm a booking that was not found', () => {
    const text = bookedTourKnowledge({
      enquiryTitle: 'The Kerala Odyssey',
      bookedTour: { firstName: null, booking: null },
    });
    expect(text).toContain('no booking for it was found');
    expect(text).toContain('Never confirm or describe a booking');
  });
});

describe('bookedTourFromContext', () => {
  it('picks the booking for the page tour, not the soonest trip', () => {
    expect(bookedTourFromContext(CONTEXT, 'the-kerala-odyssey')).toEqual({
      firstName: 'Asha',
      booking: BOOKING,
    });
  });

  it('has no booking when the number is unknown', () => {
    expect(bookedTourFromContext(null, 'the-kerala-odyssey')).toEqual({
      firstName: null,
      booking: null,
    });
  });
});

function fakeDb(phone: string | null): SupabaseClient {
  const query = {
    select: () => query,
    eq: () => query,
    maybeSingle: async () => ({ data: phone ? { phone } : null }),
  };
  return { from: () => query } as unknown as SupabaseClient;
}

describe('loadContactCustomer', () => {
  const api = { apiBase: 'https://api.example.com/api', apiKey: 'k' };

  it('looks the customer up by the contact phone', async () => {
    const fetchContext = vi.fn().mockResolvedValue(CONTEXT);
    const deps: BookedTourDeps = {
      loadConfig: vi.fn().mockResolvedValue(api),
      fetchContext,
    };
    const result = await loadContactCustomer({
      db: fakeDb('919876543210'),
      conversationId: 'c1',
      contactId: 'ct1',
      deps,
    });
    expect(fetchContext.mock.calls[0][0]).toMatchObject({ ...api, phone: '919876543210' });
    expect(result?.customer.firstName).toBe('Asha');
  });

  it('finds nobody when the contact has no phone', async () => {
    const deps: BookedTourDeps = { loadConfig: vi.fn(), fetchContext: vi.fn() };
    const result = await loadContactCustomer({
      db: fakeDb(null),
      conversationId: 'c1',
      contactId: 'ct1',
      deps,
    });
    expect(result).toBeNull();
    expect(deps.fetchContext).not.toHaveBeenCalled();
  });

  it('finds nobody when the lookup fails', async () => {
    const deps: BookedTourDeps = {
      loadConfig: vi.fn().mockResolvedValue(api),
      fetchContext: vi.fn().mockRejectedValue(new Error('down')),
    };
    const result = await loadContactCustomer({
      db: fakeDb('919876543210'),
      conversationId: 'c1',
      contactId: 'ct1',
      deps,
    });
    expect(result).toBeNull();
  });
});
