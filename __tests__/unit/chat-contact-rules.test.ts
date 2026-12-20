import {
  ChatContactBlockedError,
  chatSendKinds,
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
    ['Here are photos https://example.com/house.jpg', ['link']],
    ['see mywork.com', ['link']],
    ['sam@gmail.com and www.example.com', ['email', 'link']],
  ])('finds %s', (text, kinds) => {
    expect(findChatContactInfo(text)).toEqual(kinds);
  });

  it.each([
    'See you at 5pm, the job is $120',
    'Order #1234567 arrives Friday',
    'support@bountyfinder.app',
    'Call Bounty at +1 (949) 370-0909',
    'The job: https://bountyfinder.net/b/123',
    'Open www.bountyfinder.app to hire',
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

describe('links, photos and files (20261219120000)', () => {
  it('adds attachment when a photo or file is staged', () => {
    expect(chatSendKinds('', true)).toEqual(['attachment']);
    expect(chatSendKinds('sam@gmail.com', true)).toEqual(['email', 'attachment']);
    expect(chatSendKinds('hello', false)).toEqual([]);
  });

  it('names every kind and says all of it opens up once money is held', () => {
    expect(describeChatContactBlock(['attachment', 'link', 'phone'])).toBe(
      "Remove the phone number, link and photo or file to send this. You can share contact details, links, photos and files once the poster has hired someone and the job's money is held, so the job stays protected.",
    );
  });

  it('reads the new kinds from the server refusal', () => {
    const err = { message: 'chat_contact_info_before_escrow', details: 'phone,email,link,attachment,other' };
    expect(kindsFromRefusal(err)).toEqual(['phone', 'email', 'link', 'attachment']);
  });
});
