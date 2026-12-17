/**
 * Recognises the pre-filled message a tour page's WhatsApp button sends, e.g.
 *
 *   "Hi Amstago! Thinking about the Kerala Itinerary 7 Days (7 days) for my
 *    next trip. Need some help!"
 *
 * or, from a traveller who has asked for a quote for that tour,
 *
 *   "Hi Amstago! I've requested a quote for The Kerala Odyssey (7 days) and
 *    have a question about it. Ref Q-ABC12345"
 *
 * or, from a traveller who has already booked that tour,
 *
 *   "Hi Amstago! I've booked The Kerala Odyssey (7 days) and have a question
 *    about my trip. https://amstago.com/tours/the-kerala-odyssey"
 *
 * and pulls out the tour the customer is asking about, so the AI can answer
 * from that tour's real details instead of a generic menu.
 */

export interface TourEnquiry {
  /** The tour's title as typed on the site, e.g. "Kerala Itinerary 7 Days". */
  title: string;
  /** The "(7 days)" suffix, when present. */
  days: number | null;
  /** The customer says they have booked this tour (still to be checked against their bookings). */
  booked: boolean;
  /** The customer says they asked for a quote for this tour (still to be checked against their requests). */
  quoteRequested: boolean;
  /** The tour's slug from a "/tours/<slug>" link in the message, when present. */
  slug: string | null;
}

const MAX_TITLE_LENGTH = 120;
const MAX_SLUG_LENGTH = 100;

// "Thinking about [the] <title> [(N days)] for my next trip". The title is
// lazy so the optional "(N days)" and the trailing phrase stay out of it.
const ENQUIRY_PATTERN =
  /thinking about (?:the )?(.+?)\s*(?:\((\d{1,3})\s*days?\))?\s*for my next trip/i;
// "I've booked <title> [(N days)] and have a question". "The" is kept, as it is
// often part of the tour's own name ("The Kerala Odyssey").
const BOOKED_PATTERN =
  /i(?:'|\u2019)?ve booked (.+?)\s*(?:\((\d{1,3})\s*days?\))?\s*and have a question/i;
const QUOTE_PATTERN =
  /i(?:'|\u2019)?ve requested a quote for (.+?)\s*(?:\((\d{1,3})\s*days?\))?\s*and have a question/i;
const SLUG_PATTERN = /\/tours\/([a-z0-9]+(?:-[a-z0-9]+)*)/i;

/** The tour a customer message is asking about, or null for any other text. */
export function parseTourEnquiry(
  text: string | null | undefined
): TourEnquiry | null {
  if (!text) return null;
  const bookedMatch = BOOKED_PATTERN.exec(text);
  const quoteMatch = bookedMatch ? null : QUOTE_PATTERN.exec(text);
  const match = bookedMatch ?? quoteMatch ?? ENQUIRY_PATTERN.exec(text);
  if (!match) return null;

  const title = match[1].replace(/\s+/g, ' ').trim();
  if (!title || title.length > MAX_TITLE_LENGTH) return null;

  const days = match[2] ? Number(match[2]) : null;
  const slug = SLUG_PATTERN.exec(text)?.[1]?.toLowerCase() ?? null;
  return {
    title,
    days,
    booked: bookedMatch !== null,
    quoteRequested: quoteMatch !== null,
    slug: slug && slug.length <= MAX_SLUG_LENGTH ? slug : null,
  };
}

/** The slug to look the tour up by: the link's, else one made from the title. */
export function enquirySlug(enquiry: TourEnquiry): string {
  return enquiry.slug ?? titleToSlug(enquiry.title);
}

/** The newest enquiry in a list of customer messages (oldest first). */
export function findLatestTourEnquiry(
  texts: ReadonlyArray<string | null | undefined>
): TourEnquiry | null {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const enquiry = parseTourEnquiry(texts[i]);
    if (enquiry) return enquiry;
  }
  return null;
}

/** "Kerala Itinerary 7 Days" -> "kerala-itinerary-7-days", for a tour lookup. */
export function titleToSlug(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SLUG_LENGTH);
}
