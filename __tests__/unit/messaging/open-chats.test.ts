/**
 * Pushes for a chat someone is reading (#1193): no banner over the chat, no
 * copy left in the phone's notification list once it has been read.
 */
const mockPresented = jest.fn();
const mockDismiss = jest.fn((_id: string) => Promise.resolve());
let mockHandler: ((notification: unknown) => Promise<Record<string, boolean>>) | null = null;

jest.mock('expo-notifications', () => ({
  getPresentedNotificationsAsync: () => mockPresented(),
  dismissNotificationAsync: (id: string) => mockDismiss(id),
  setNotificationHandler: (options: { handleNotification: typeof mockHandler }) => {
    mockHandler = options.handleNotification;
  },
}));
jest.mock('../../../lib/supabase', () => ({ supabase: { auth: {}, from: jest.fn() } }));
jest.mock('../../../lib/posthog', () => ({ capture: jest.fn() }));

import { dismissChatPushes, isForOpenChat, showChats } from '../../../lib/messaging/open-chats';
import '../../../lib/services/notification-service';

const push = (identifier: string, data: Record<string, unknown>) => ({ request: { identifier, content: { data } } });
const shownFor = (data: Record<string, unknown>) => mockHandler!(push('p', data));

beforeEach(() => {
  mockDismiss.mockClear();
  mockPresented.mockReset();
});

describe('a push that arrives while the app is open', () => {
  it('stays quiet for the chat on screen, and only while it is', async () => {
    const message = { type: 'message', conversationId: 'chat-1' };
    expect(await shownFor(message)).toMatchObject({ shouldShowBanner: true, shouldPlaySound: true, shouldShowList: true });

    const leave = showChats(['chat-1', 'chat-2']);
    expect(await shownFor(message)).toMatchObject({ shouldShowBanner: false, shouldPlaySound: false, shouldShowList: false });
    // The database's spelling, which older rows carry on its own.
    expect(isForOpenChat({ type: 'message', conversation_id: 'chat-2' })).toBe(true);

    leave();
    expect(await shownFor(message)).toMatchObject({ shouldShowBanner: true, shouldShowList: true });
  });

  it('still shows another chat, and anything that is not a message', async () => {
    const leave = showChats(['chat-1']);
    expect(await shownFor({ type: 'message', conversationId: 'chat-9' })).toMatchObject({ shouldShowBanner: true });
    expect(await shownFor({ type: 'cancellation_request', conversationId: 'chat-1' })).toMatchObject({ shouldShowBanner: true });
    expect(isForOpenChat(undefined)).toBe(false);
    leave();
  });

  it('two screens can hold chats at once, as when one opens over another', () => {
    const leaveFirst = showChats(['chat-1']);
    const leaveSecond = showChats(['chat-1']);
    leaveSecond();
    expect(isForOpenChat({ type: 'message', conversationId: 'chat-1' })).toBe(true);
    leaveFirst();
    expect(isForOpenChat({ type: 'message', conversationId: 'chat-1' })).toBe(false);
  });
});

describe('dismissChatPushes', () => {
  it("takes out that chat's messages and nothing else", async () => {
    mockPresented.mockResolvedValue([
      push('a', { type: 'message', conversationId: 'chat-1' }),
      push('b', { type: 'message', conversationId: 'chat-2' }),
      push('c', { type: 'application', conversationId: 'chat-1' }),
      push('d', { type: 'message', conversation_id: 'chat-1' }),
      push('e', {}),
    ]);
    await dismissChatPushes('chat-1');
    expect(mockDismiss.mock.calls.map(([id]) => id)).toEqual(['a', 'd']);
  });

  it('never throws where the phone cannot answer, such as the web', async () => {
    mockPresented.mockRejectedValue(new Error('unavailable'));
    await expect(dismissChatPushes('chat-1')).resolves.toBeUndefined();
    expect(mockDismiss).not.toHaveBeenCalled();
  });
});
