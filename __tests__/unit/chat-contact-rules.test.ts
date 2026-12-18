import {
  ChatContactBlockedError,
  describeChatContactBlock,
  findChatContactInfo,
  isChatContactRefusal,
  kindsFromRefusal,
} from '../../lib/utils/chat-contact-rules';

describe('chat contact rules (20261218130000)', () => {
  it.each([
    ['call me 415-555-0123', ['phone']],
    ['(415) 555 0123', ['phone']],
    ['four one zero 5 five 5 0 one two three', ['phone']],
    ['sam@gmail.com', ['email']],
    ['sam @gmail . com', ['email']],
    ['sam (at) yahoo (dot) com', ['email']],
    ['sam at gmail dot com', ['email']],
    ['415.555.0123 or sam@gmail.com', ['phone', 'email']],
  ])('finds %s', (text, kinds) => {
    expect(findChatContactInfo(text)).toEqual(kinds);
  });

  it.each([
    'See you at 5pm, the job is $120',
    'Here are photos https://example.com/house.jpg',
    'Order #1234567 arrives Friday',
    'support@bountyfinder.app',
    'Call Bounty at +1 (949) 370-0909',
    '',
  ])('lets through %s', (text) => {
    expect(findChatContactInfo(text)).toEqual([]);
  });

  it('explains what to remove and when sharing opens up', () => {
    expect(describeChatContactBlock(['email', 'phone'])).toBe(
      "Remove the phone number and email address to send this. You can share contact details once the poster has hired someone and the job's money is held, so the job stays protected.",
    );
  });

  it('recognises the server refusal and its kinds', () => {
    const err = { message: 'chat_contact_info_before_escrow', details: 'phone,email', code: '23514' };
    expect(isChatContactRefusal(err)).toBe(true);
    expect(kindsFromRefusal(err)).toEqual(['phone', 'email']);
    expect(isChatContactRefusal({ message: 'network down' })).toBe(false);
    expect(isChatContactRefusal(new ChatContactBlockedError(['phone']))).toBe(true);
  });
});
