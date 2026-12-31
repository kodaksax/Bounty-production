import {
  NEW_CHAT_DAILY_LIMIT,
  NEW_CHAT_LIMIT_REFUSAL,
  NewChatLimitError,
  describeNewChatLimit,
  isNewChatLimitRefusal,
  limitFromRefusal,
} from 'lib/utils/chat-new-chat-limit';
import { isChatContactRefusal } from 'lib/utils/chat-contact-rules';

describe('daily new-chat limit before a first hire (20261231130000)', () => {
  it('says how many, why, and that replies still work', () => {
    expect(describeNewChatLimit(3)).toBe(
      "You've started 3 new chats with applicants today. Until your first hire, you can start up to 3 a day. " +
        'You can still reply to anyone who messages you, and the limit goes away once you hire someone.'
    );
    expect(describeNewChatLimit(1)).toContain('1 new chat with applicants');
  });

  it('never mentions paying outside the app', () => {
    expect(describeNewChatLimit()).not.toMatch(/venmo|cash|zelle|paypal/i);
  });

  it('recognises the server refusal and reads its limit', () => {
    const err = { code: '23514', message: NEW_CHAT_LIMIT_REFUSAL, details: '3' };
    expect(isNewChatLimitRefusal(err)).toBe(true);
    expect(limitFromRefusal(err)).toBe(3);
    expect(limitFromRefusal({ message: NEW_CHAT_LIMIT_REFUSAL, details: '' })).toBe(NEW_CHAT_DAILY_LIMIT);
    expect(limitFromRefusal({ message: NEW_CHAT_LIMIT_REFUSAL, details: 'x' })).toBe(NEW_CHAT_DAILY_LIMIT);
  });

  it('is not mistaken for the contact rule, or the other way round', () => {
    expect(isChatContactRefusal({ message: NEW_CHAT_LIMIT_REFUSAL })).toBe(false);
    expect(isNewChatLimitRefusal({ message: 'chat_contact_info_before_escrow' })).toBe(false);
    expect(isNewChatLimitRefusal(null)).toBe(false);
    expect(isNewChatLimitRefusal(new Error('network down'))).toBe(false);
  });

  it('the error carries the copy and the limit', () => {
    const e = new NewChatLimitError(2);
    expect(e.name).toBe('NewChatLimitError');
    expect(e.limit).toBe(2);
    expect(e.message).toBe(describeNewChatLimit(2));
    expect(isNewChatLimitRefusal(e)).toBe(true);
  });
});
