/* eslint-env jest */
import { act, renderHook, waitFor } from '@testing-library/react-native';
import * as messageService from '../../../lib/services/message-service';
import * as dataUtils from '../../../lib/utils/data-utils';
jest.mock('expo-clipboard', () => ({ setStringAsync: jest.fn() }));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../lib/services/message-service', () => ({
  messageService: {
    sendMessage: jest.fn(),
  },
}));
jest.mock('../../../lib/utils/data-utils', () => ({
  getCurrentUserId: jest.fn(),
}));
jest.mock('../../../lib/services/supabase-messaging', () => ({
  fetchMessages: jest.fn().mockResolvedValue([]),
  sendMessage: jest.fn(),
  subscribeToMessages: jest.fn().mockReturnValue(() => {}),
  unsubscribe: jest.fn(),
}));

describe('useMessages (local conversation)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('forwards replyTo and shows it on the optimistic message', async () => {
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('user-1');

    let resolveSend: (value: unknown) => void = () => {};
    (messageService.messageService.sendMessage as jest.Mock).mockReturnValue(
      new Promise(resolve => {
        resolveSend = resolve;
      })
    );

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages('conv-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    act(() => {
      result.current.sendMessage('yes', null, 'orig-1');
    });

    // The quote must show immediately, before the server round-trip.
    expect(result.current.messages[0].replyTo).toBe('orig-1');
    expect(messageService.messageService.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      'yes',
      'user-1',
      undefined,
      null,
      'orig-1'
    );

    await act(async () => {
      resolveSend({
        message: {
          id: 'real-1',
          conversationId: 'conv-1',
          senderId: 'user-1',
          text: 'yes',
          createdAt: new Date().toISOString(),
          status: 'sent',
          replyTo: 'orig-1',
        },
      });
    });

    expect(result.current.messages[0].replyTo).toBe('orig-1');
  });

  it('replaces temp message with sent message on success', async () => {
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('user-1');

    const sentMessage = {
      id: 'real-1',
      conversationId: 'conv-1',
      senderId: 'user-1',
      text: 'hello',
      createdAt: new Date().toISOString(),
      status: 'sent',
    };

    (messageService.messageService.sendMessage as jest.Mock).mockResolvedValue({
      message: sentMessage,
    });

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages('conv-1'));

    // Wait for initial load (non-UUID)
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.sendMessage('hello');
    });

    expect(result.current.messages).toEqual([sentMessage]);
    expect(result.current.error).toBeNull();
  });

  it('removes only the specific failed temp message when another temp remains', async () => {
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('user-1');

    // Create a controllable promise for first send
    let resolveFirst: (value: any) => void = () => {};
    const firstPromise = new Promise(resolve => {
      resolveFirst = resolve;
    });

    (messageService.messageService.sendMessage as jest.Mock)
      .mockImplementationOnce(() => firstPromise) // first call unresolved
      .mockRejectedValueOnce(new Error('failed second'));

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages('conv-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Start first send, don't await
    act(() => {
      result.current.sendMessage('first');
    });

    // Now a temp message should exist
    expect(result.current.messages.some((m: any) => m.id && m.id.startsWith('temp-'))).toBe(true);

    const tempIdsBefore = result.current.messages.map((m: any) => m.id);

    // Start second send and await (internal error handling prevents throw)
    await act(async () => {
      await result.current.sendMessage('second');
    });

    // After second send failed, at least one temp message (the first) should remain
    const tempIdsAfter = result.current.messages.map((m: any) => m.id);
    expect(tempIdsAfter.some(id => id && id.startsWith('temp-'))).toBe(true);

    // Resolve first send with real message
    const realFirst = {
      id: 'real-first',
      conversationId: 'conv-1',
      senderId: 'user-1',
      text: 'first',
      createdAt: new Date().toISOString(),
      status: 'sent',
    };

    await act(async () => {
      resolveFirst({ message: realFirst });
    });

    // Wait for replacement
    await waitFor(() => {
      expect(result.current.messages.some((m: any) => m.id === realFirst.id)).toBe(true);
    });
  });
  it('passes the attachment URL through to the local send path', async () => {
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('user-1');

    const sentMessage = {
      id: 'real-media',
      conversationId: 'conv-1',
      senderId: 'user-1',
      text: '',
      mediaUrl: 'https://cdn.example.com/photo.jpg',
      createdAt: new Date().toISOString(),
      status: 'sent',
    };

    (messageService.messageService.sendMessage as jest.Mock).mockResolvedValue({
      message: sentMessage,
    });

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages('conv-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    await act(async () => {
      await result.current.sendMessage('', 'https://cdn.example.com/photo.jpg');
    });

    expect(messageService.messageService.sendMessage).toHaveBeenCalledWith(
      'conv-1',
      '',
      'user-1',
      undefined,
      'https://cdn.example.com/photo.jpg',
      // replyTo — not a reply
      undefined
    );
    expect(result.current.messages).toEqual([sentMessage]);
  });

  it('returns failure and marks the message failed when the service returns an error', async () => {
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('user-1');

    // messageService.sendMessage resolves with `{ message: {}, error }` when it
    // rejects a message rather than throwing.
    (messageService.messageService.sendMessage as jest.Mock).mockResolvedValue({
      message: {},
      error: 'Message cannot be empty',
    });

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages('conv-1'));

    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    let sendResult: boolean | undefined;
    await act(async () => {
      sendResult = await result.current.sendMessage('hi');
    });

    expect(sendResult).toBe(false);
    expect(result.current.error).toBe('Message cannot be empty');
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].status).toBe('failed');
    expect(result.current.messages[0].text).toBe('hi');
  });
});

describe('useMessages (Supabase conversation)', () => {
  const CONV = '11111111-2222-4333-8444-555555555555';
  const supabaseMessaging = require('../../../lib/services/supabase-messaging');

  beforeEach(() => {
    jest.clearAllMocks();
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('user-1');
    supabaseMessaging.fetchMessages.mockResolvedValue([]);
    supabaseMessaging.subscribeToMessages.mockReturnValue(() => {});
  });

  it('retries a failed send with the same client message id, so it cannot be stored twice', async () => {
    // First attempt: the response is lost (it may or may not have landed).
    supabaseMessaging.sendMessage
      .mockRejectedValueOnce(new Error('Network request failed'))
      .mockImplementationOnce(
        async (_c: string, text: string, sender: string, _m: unknown, _r: unknown, opts: any) => ({
          id: opts.clientMessageId,
          conversationId: CONV,
          senderId: sender,
          text,
          createdAt: new Date().toISOString(),
          status: 'sent',
        })
      );

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.sendMessage('hello');
    });
    const failed = result.current.messages.find((m: any) => m.status === 'failed');
    expect(failed).toBeTruthy();
    const firstId = supabaseMessaging.sendMessage.mock.calls[0][5].clientMessageId;
    expect(firstId).toMatch(/^[0-9a-f-]{36}$/);

    await act(async () => {
      await result.current.retryMessage(failed.id);
    });

    expect(supabaseMessaging.sendMessage).toHaveBeenCalledTimes(2);
    expect(supabaseMessaging.sendMessage.mock.calls[1][5].clientMessageId).toBe(firstId);
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toEqual(
      expect.objectContaining({ id: firstId, status: 'sent', text: 'hello' })
    );
  });

  it('gives every new message its own client id', async () => {
    supabaseMessaging.sendMessage.mockImplementation(
      async (_c: string, text: string, sender: string, _m: unknown, _r: unknown, opts: any) => ({
        id: opts.clientMessageId,
        conversationId: CONV,
        senderId: sender,
        text,
        createdAt: new Date().toISOString(),
        status: 'sent',
      })
    );

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.sendMessage('ok');
    });
    await act(async () => {
      await result.current.sendMessage('ok');
    });

    const [a, b] = supabaseMessaging.sendMessage.mock.calls.map((c: any[]) => c[5].clientMessageId);
    expect(a).not.toBe(b);
    expect(result.current.messages).toHaveLength(2);
  });
});
