// A message the server refuses under the chat contact rule is refused again
// on every resend, so it must not be left as a failed bubble with "Try again"
// (people rage-tapped one). The send reports failure, which is what makes the
// chat screens put the text back in the composer.

const mockTrackEvent = jest.fn().mockResolvedValue(undefined);
const mockSendMessage = jest.fn();

jest.mock('lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...a: unknown[]) => mockTrackEvent(...a) },
}));
jest.mock('lib/services/supabase-messaging', () => ({
  sendMessage: (...a: unknown[]) => mockSendMessage(...a),
  fetchMessages: jest.fn().mockResolvedValue([]),
  getCachedMessages: jest.fn().mockResolvedValue([]),
  subscribeToMessages: jest.fn().mockReturnValue(() => {}),
}));
jest.mock('lib/services/message-service', () => ({
  messageService: { sendMessage: jest.fn() },
}));
jest.mock('lib/utils/data-utils', () => ({
  getCurrentUserId: () => 'user-1',
}));
jest.mock('lib/services/monitoring', () => ({ reportError: jest.fn() }));
jest.mock('lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));

import { act, renderHook, waitFor } from '@testing-library/react-native';
import { ChatContactBlockedError, describeChatContactBlock } from 'lib/utils/chat-contact-rules';
import { NewChatLimitError, describeNewChatLimit } from 'lib/utils/chat-new-chat-limit';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { useMessages, CHAT_CLOSED_MESSAGE } = require('hooks/useMessages');

const CONVERSATION_ID = 'a1b2c3d4-e5f6-4789-8abc-1234567890ab';
const TEXT = 'call me at 415-555-0123';

async function renderReady() {
  const hook = renderHook(() => useMessages(CONVERSATION_ID));
  await waitFor(() => expect(hook.result.current.loading).toBe(false));
  return hook;
}

describe('useMessages when the chat contact rule refuses a send', () => {
  beforeEach(() => {
    mockTrackEvent.mockClear();
    mockSendMessage.mockReset();
  });

  it('removes the bubble instead of offering Try again, and explains why', async () => {
    mockSendMessage.mockRejectedValue(new ChatContactBlockedError(['phone']));
    const { result } = await renderReady();

    let sent: boolean | undefined;
    await act(async () => { sent = await result.current.sendMessage(TEXT); });

    expect(sent).toBe(false);
    expect(result.current.messages).toEqual([]);
    expect(result.current.messages.some((m: { status?: string }) => m.status === 'failed')).toBe(false);
    expect(result.current.error).toBe(describeChatContactBlock(['phone']));
    expect(mockTrackEvent).toHaveBeenCalledWith('message_send_failed', {
      reason: 'contact_blocked',
      is_retry: false,
    });
  });

  // The daily new-chat limit before a first hire (20261231130000) is refused
  // again until the next day, so it is handled like the contact rule.
  it('removes the bubble and explains the daily new-chat limit', async () => {
    mockSendMessage.mockRejectedValue(new NewChatLimitError(3));
    const { result } = await renderReady();

    let sent: boolean | undefined;
    await act(async () => { sent = await result.current.sendMessage('Hi, are you free Saturday?'); });

    expect(sent).toBe(false);
    expect(result.current.messages).toEqual([]);
    expect(result.current.error).toBe(describeNewChatLimit(3));
    expect(result.current.error).not.toMatch(/try again/i);
    expect(mockTrackEvent).toHaveBeenCalledWith('message_send_failed', {
      reason: 'new_chat_limit',
      is_retry: false,
    });
  });

  // People kept resending to chats the server had closed, because the copy said
  // to tap Try again.
  it('does not ask for a resend when the server takes no messages in this chat', async () => {
    mockSendMessage.mockRejectedValue({
      code: '42501',
      message: 'new row violates row-level security policy for table "messages"',
    });
    const { result } = await renderReady();

    await act(async () => { await result.current.sendMessage('still there?'); });

    expect(result.current.error).toBe(CHAT_CLOSED_MESSAGE);
    expect(result.current.error).not.toMatch(/try again/i);
    expect(result.current.messages[0]).toMatchObject({ text: 'still there?', status: 'failed' });
    expect(mockTrackEvent).toHaveBeenCalledWith('message_send_failed', {
      reason: 'chat_closed',
      is_retry: false,
    });
  });

  it('keeps Try again for other failures, and hands back the text when a retry is refused', async () => {
    mockSendMessage.mockRejectedValueOnce(new Error('network down'));
    const { result } = await renderReady();

    await act(async () => { await result.current.sendMessage(TEXT); });
    const failed = result.current.messages[0];
    expect(failed.status).toBe('failed');
    expect(mockTrackEvent).toHaveBeenLastCalledWith('message_send_failed', {
      reason: 'other',
      is_retry: false,
    });

    mockSendMessage.mockRejectedValueOnce(new ChatContactBlockedError(['phone']));
    let refused: string | null = null;
    await act(async () => { refused = await result.current.retryMessage(failed.id); });

    expect(refused).toBe(TEXT);
    expect(result.current.messages).toEqual([]);
    expect(mockTrackEvent).toHaveBeenLastCalledWith('message_send_failed', {
      reason: 'contact_blocked',
      is_retry: true,
    });
  });
});
