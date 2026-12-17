import { describe, expect, it } from 'vitest';
import {
  enquirySlug,
  findLatestTourEnquiry,
  parseTourEnquiry,
  titleToSlug,
} from './tour-enquiry';

const KERALA =
  'Hi Amstago! Thinking about the Kerala Itinerary 7 Days (7 days) for my next trip. Need some help!';

describe('parseTourEnquiry', () => {
  it('reads the tour and its length from the site message', () => {
    expect(parseTourEnquiry(KERALA)).toEqual({
      title: 'Kerala Itinerary 7 Days',
      days: 7,
      booked: false,
      quoteRequested: false,
      slug: null,
    });
  });

  it('works without the days suffix or the word "the"', () => {
    expect(
      parseTourEnquiry('Thinking about Goa Beach Escape for my next trip.')
    ).toEqual({ title: 'Goa Beach Escape', days: null, booked: false, quoteRequested: false, slug: null });
  });

  it('ignores case and extra spaces', () => {
    expect(
      parseTourEnquiry(
        'THINKING ABOUT THE  Spiti   Valley (9 Days) FOR MY NEXT TRIP'
      )
    ).toEqual({ title: 'Spiti Valley', days: 9, booked: false, quoteRequested: false, slug: null });
  });

  it.each([
    ['ordinary text', 'Hi, what is the price of Kerala?'],
    ['an empty string', ''],
    ['nothing', null],
    ['text without the trailing phrase', 'Thinking about Kerala'],
  ])('returns null for %s', (_label, text) => {
    expect(parseTourEnquiry(text as string | null)).toBeNull();
  });

  it('refuses an absurdly long title', () => {
    const long = `Thinking about the ${'x'.repeat(200)} for my next trip`;
    expect(parseTourEnquiry(long)).toBeNull();
  });
});

describe('findLatestTourEnquiry', () => {
  it('picks the newest enquiry in the chat', () => {
    const latest = findLatestTourEnquiry([
      'Thinking about the Goa Trip for my next trip',
      'ok',
      KERALA,
      'what is the price?',
    ]);
    expect(latest?.title).toBe('Kerala Itinerary 7 Days');
  });

  it('returns null when nobody asked about a tour', () => {
    expect(findLatestTourEnquiry(['hi', null, 'price?'])).toBeNull();
  });
});

describe('titleToSlug', () => {
  it('lower-cases and joins words with dashes', () => {
    expect(titleToSlug('Kerala Itinerary 7 Days')).toBe(
      'kerala-itinerary-7-days'
    );
  });

  it('strips accents and punctuation', () => {
    expect(titleToSlug("Café & Co: Goa's Best!")).toBe('cafe-co-goa-s-best');
  });

  it('caps the length', () => {
    expect(titleToSlug('a '.repeat(200)).length).toBeLessThanOrEqual(100);
  });
});

const BOOKED =
  "Hi Amstago! I've booked The Kerala Odyssey (7 days) and have a question about my trip.\nhttps://amstago.com/tours/the-kerala-odyssey";

describe('parseTourEnquiry for a booked tour', () => {
  it('reads the booked tour, keeping "The" in its name, and the link slug', () => {
    expect(parseTourEnquiry(BOOKED)).toEqual({
      title: 'The Kerala Odyssey',
      days: 7,
      booked: true,
      quoteRequested: false,
      slug: 'the-kerala-odyssey',
    });
  });

  it('accepts a curly apostrophe and no link', () => {
    expect(
      parseTourEnquiry('I\u2019ve booked Goa Getaway and have a question')
    ).toEqual({ title: 'Goa Getaway', days: null, booked: true, quoteRequested: false, slug: null });
  });

  it('picks up a tour link in an ordinary enquiry too', () => {
    const enquiry = parseTourEnquiry(
      'Thinking about the Goa Trip for my next trip. http://localhost:5173/tours/goa-trip-2026'
    );
    expect(enquiry?.booked).toBe(false);
    expect(enquiry?.slug).toBe('goa-trip-2026');
  });
});

describe('enquirySlug', () => {
  it('prefers the link slug over the title', () => {
    expect(
      enquirySlug({ title: 'Kerala Odyssey', days: null, booked: true, quoteRequested: false, slug: 'the-kerala-odyssey' })
    ).toBe('the-kerala-odyssey');
  });

  it('falls back to a slug made from the title', () => {
    expect(
      enquirySlug({ title: 'The Kerala Odyssey', days: null, booked: true, quoteRequested: false, slug: null })
    ).toBe('the-kerala-odyssey');
  });
});

describe('parseTourEnquiry for a requested quote', () => {
  it('reads the tour, its days and link, and marks it as a quote request', () => {
    expect(
      parseTourEnquiry(
        "Hi Amstago! I've requested a quote for The Kerala Odyssey (7 days) and have a question about it. Ref Q-ABC12345\nhttps://amstago.com/tours/the-kerala-odyssey"
      )
    ).toEqual({
      title: 'The Kerala Odyssey',
      days: 7,
      booked: false,
      quoteRequested: true,
      slug: 'the-kerala-odyssey',
    });
  });
});
