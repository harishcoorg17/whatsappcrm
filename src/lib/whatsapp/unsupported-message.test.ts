import { describe, expect, it } from 'vitest';
import {
  UNSUPPORTED_PREFIX,
  buildUnsupportedText,
  isUnsupportedText,
  parseUnsupportedText,
} from './unsupported-message';

describe('unsupported message placeholder', () => {
  it('includes the Meta code and title when present', () => {
    const text = buildUnsupportedText([
      { code: 131051, title: 'Unsupported message type' },
    ]);
    expect(text.startsWith(UNSUPPORTED_PREFIX)).toBe(true);
    expect(text).toContain('(Meta code 131051: Unsupported message type)');
    expect(parseUnsupportedText(text).detail).toBe(
      'Meta code 131051: Unsupported message type'
    );
  });

  it('omits the detail when Meta sent no error', () => {
    const text = buildUnsupportedText(undefined);
    expect(text).not.toContain('(');
    expect(parseUnsupportedText(text).detail).toBeNull();
  });

  it('recognises stored placeholders, old and new', () => {
    expect(isUnsupportedText(buildUnsupportedText([]))).toBe(true);
    expect(
      isUnsupportedText(
        '[Message type not supported by WhatsApp Business — ask the customer to resend as text, photo or voice note]'
      )
    ).toBe(true);
    expect(isUnsupportedText('hello')).toBe(false);
    expect(isUnsupportedText(null)).toBe(false);
  });
});
