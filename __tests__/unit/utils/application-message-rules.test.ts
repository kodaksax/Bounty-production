import cases from '../../fixtures/application-contact-cases.json';
import {
  APPLICATION_MESSAGE_MAX_LENGTH,
  checkApplicationMessage,
  describeContactInfo,
  describeServerMessageRefusal,
  findContactInfo,
  formatMessageCounter,
} from '../../../lib/utils/application-message-rules';

describe('findContactInfo (shared fixture, also run against the SQL function)', () => {
  it.each(cases.cases.map((c) => [c.text, c.kinds] as const))('%j -> %j', (text, kinds) => {
    expect(findContactInfo(text)).toEqual(kinds);
  });

  it('covers every example from the customer brief', () => {
    for (const text of ['(443) 547-5892', '443-547-5892', '4435475892', 'name@example.com', 'www.example.com', 'https://example.com', 'example dot com']) {
      expect(findContactInfo(text).length).toBeGreaterThan(0);
    }
  });
});

describe('checkApplicationMessage', () => {
  it('accepts a message of exactly the limit', () => {
    expect(checkApplicationMessage('a'.repeat(APPLICATION_MESSAGE_MAX_LENGTH))).toEqual({ ok: true });
  });

  it('counts the trimmed text, as the server does', () => {
    expect(checkApplicationMessage(`  ${'a'.repeat(APPLICATION_MESSAGE_MAX_LENGTH)}  \n`)).toEqual({ ok: true });
  });

  it('rejects one character over the limit and says by how much', () => {
    const res = checkApplicationMessage('a'.repeat(APPLICATION_MESSAGE_MAX_LENGTH + 1));
    expect(res).toMatchObject({ ok: false, reason: 'too_long' });
    expect((res as { message: string }).message).toBe('Your message is 1 character too long. Keep it to 1,000.');
  });

  it('names what to remove, and never rewrites the text', () => {
    const text = 'Call 443-547-5892 or john@example.com';
    const res = checkApplicationMessage(text);
    expect(res).toEqual({
      ok: false,
      reason: 'contact_info',
      kinds: ['phone', 'email'],
      message: 'Remove the phone number and the email address from your message. You can share contact details once the poster chooses you.',
    });
    expect(text).toBe('Call 443-547-5892 or john@example.com');
  });

  it('counts an emoji as one character, as the server does (code points)', () => {
    const emoji = String.fromCodePoint(0x1f600);
    const text = 'a'.repeat(940) + emoji.repeat(60);
    expect(text.length).toBe(1060);
    expect(checkApplicationMessage(text)).toEqual({ ok: true });
    expect(checkApplicationMessage(text + 'a')).toMatchObject({ ok: false, reason: 'too_long' });
  });

  it('treats an empty message as fine (the message is optional on small jobs)', () => {
    expect(checkApplicationMessage('')).toEqual({ ok: true });
    expect(checkApplicationMessage(null)).toEqual({ ok: true });
  });
});

describe('copy', () => {
  it('lists three kinds with commas', () => {
    expect(describeContactInfo(['link', 'phone', 'email'])).toBe(
      'Remove the phone number, the email address and the website link from your message. You can share contact details once the poster chooses you.'
    );
  });

  it('formats the counter', () => {
    expect(formatMessageCounter(0)).toBe('0 / 1,000');
    expect(formatMessageCounter(1000)).toBe('1,000 / 1,000');
  });

  it("maps the server's refusals to the same words", () => {
    expect(
      describeServerMessageRefusal({ message: 'application_message_contact_info', details: 'phone,link' })
    ).toBe(describeContactInfo(['phone', 'link']));
    expect(
      describeServerMessageRefusal({
        message: 'new row for relation "bounty_requests" violates check constraint "bounty_requests_message_length"',
      })
    ).toBe('Your message is too long. Keep it to 1,000 characters.');
    expect(describeServerMessageRefusal({ message: 'duplicate key' })).toBeNull();
  });
});
