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
  getCachedMessages: jest.fn().mockResolvedValue([]),
  sendMessage: jest.fn(),
  subscribeToMessages: jest.fn().mockReturnValue(() => {}),
  unsubscribe: jest.fn(),
}));
jest.mock('../../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../../lib/services/monitoring', () => ({ reportError: jest.fn() }));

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

describe('useMessages load and refresh errors', () => {
  const CONV = '11111111-2222-4333-8444-555555555555';
  const supabaseMessaging = require('../../../lib/services/supabase-messaging');
  const { showToast } = require('../../../lib/toast');
  const theirs = {
    id: 'm-1',
    conversationId: CONV,
    senderId: 'user-2',
    text: 'hi there',
    createdAt: '2026-12-04T10:00:00Z',
    status: 'sent',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('user-1');
    supabaseMessaging.subscribeToMessages.mockReturnValue(() => {});
    supabaseMessaging.getCachedMessages.mockResolvedValue([]);
  });

  it('a failed first load with nothing saved is a load error, never an empty chat', async () => {
    supabaseMessaging.fetchMessages.mockRejectedValueOnce(new Error('Network request failed'));

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(supabaseMessaging.fetchMessages).toHaveBeenCalledWith(CONV, { throwOnError: true });
    expect(result.current.loadError).toEqual(
      expect.objectContaining({ category: 'network', retryable: true })
    );
    expect(result.current.messages).toEqual([]);

    supabaseMessaging.fetchMessages.mockResolvedValueOnce([theirs]);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.loadError).toBeNull();
    expect(result.current.messages).toEqual([theirs]);
  });

  it('a failed first load shows saved messages and says they may be out of date', async () => {
    supabaseMessaging.fetchMessages.mockRejectedValueOnce(new Error('Network request failed'));
    supabaseMessaging.getCachedMessages.mockResolvedValueOnce([theirs]);

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));

    expect(result.current.loadError).toBeNull();
    expect(result.current.messages).toEqual([theirs]);
    expect(result.current.error).toMatch(/saved messages/i);
  });

  it('a realtime refresh updates in place: no loading state, failed bubbles and their text kept', async () => {
    let onUpdate: (m?: any) => void = () => {};
    supabaseMessaging.subscribeToMessages.mockImplementation((_id: string, cb: any) => {
      onUpdate = cb;
      return () => {};
    });
    supabaseMessaging.fetchMessages.mockResolvedValue([theirs]);
    supabaseMessaging.sendMessage.mockRejectedValueOnce(new Error('Network request failed'));

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await waitFor(() => expect(supabaseMessaging.subscribeToMessages).toHaveBeenCalled());

    await act(async () => {
      await result.current.sendMessage('my unsent reply');
    });
    expect(result.current.messages.map((m: any) => m.status)).toEqual(['sent', 'failed']);

    const loadingStates: boolean[] = [];
    await act(async () => {
      onUpdate(); // a message UPDATE event
      loadingStates.push(result.current.loading);
    });
    await waitFor(() => expect(supabaseMessaging.fetchMessages).toHaveBeenCalledTimes(2));

    expect(loadingStates).not.toContain(true);
    expect(result.current.loading).toBe(false);
    expect(result.current.messages).toHaveLength(2);
    expect(result.current.messages[1]).toEqual(
      expect.objectContaining({ status: 'failed', text: 'my unsent reply' })
    );
  });

  it('drops a failed bubble once a refresh shows its message did reach the server', async () => {
    let onUpdate: (m?: any) => void = () => {};
    supabaseMessaging.subscribeToMessages.mockImplementation((_id: string, cb: any) => {
      onUpdate = cb;
      return () => {};
    });
    supabaseMessaging.fetchMessages.mockResolvedValueOnce([]);
    supabaseMessaging.sendMessage.mockRejectedValueOnce(new Error('Network request failed'));

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));
    await waitFor(() => expect(supabaseMessaging.subscribeToMessages).toHaveBeenCalled());

    await act(async () => {
      await result.current.sendMessage('did it go?');
    });
    const clientId = supabaseMessaging.sendMessage.mock.calls[0][5].clientMessageId;

    supabaseMessaging.fetchMessages.mockResolvedValueOnce([
      {
        id: clientId,
        conversationId: CONV,
        senderId: 'user-1',
        text: 'did it go?',
        createdAt: '2026-12-04T10:01:00Z',
        status: 'sent',
      },
    ]);
    await act(async () => {
      onUpdate();
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(1));
    expect(result.current.messages[0]).toEqual(
      expect.objectContaining({ id: clientId, status: 'sent' })
    );
  });

  it('a failed refresh keeps the thread and says it may be out of date', async () => {
    let onUpdate: (m?: any) => void = () => {};
    supabaseMessaging.subscribeToMessages.mockImplementation((_id: string, cb: any) => {
      onUpdate = cb;
      return () => {};
    });
    supabaseMessaging.fetchMessages.mockResolvedValueOnce([theirs]);

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.messages).toEqual([theirs]));
    await waitFor(() => expect(supabaseMessaging.subscribeToMessages).toHaveBeenCalled());

    supabaseMessaging.fetchMessages.mockRejectedValueOnce(new Error('Network request failed'));
    await act(async () => {
      onUpdate();
    });
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.messages).toEqual([theirs]);
    expect(result.current.loadError).toBeNull();
  });

  it('send failures read as plain language, and the banner can be dismissed', async () => {
    supabaseMessaging.fetchMessages.mockResolvedValue([]);
    supabaseMessaging.sendMessage.mockRejectedValueOnce({
      code: 'PGRST301',
      message: 'JWSError JWSInvalidSignature',
      details: 'raw backend detail',
    });

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.sendMessage('hello');
    });
    expect(result.current.error).toBeTruthy();
    expect(result.current.error).not.toMatch(/JWS|PGRST|raw backend/);

    act(() => {
      result.current.dismissError();
    });
    expect(result.current.error).toBeNull();
  });

  it('keeps suspended/banned copy as written', async () => {
    supabaseMessaging.fetchMessages.mockResolvedValue([]);
    const suspended =
      'Your account is temporarily suspended pending review. You can appeal this decision by contacting support.';
    supabaseMessaging.sendMessage.mockRejectedValueOnce(new Error(suspended));

    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.sendMessage('hello');
    });
    expect(result.current.error).toBe(suspended);
  });

  it('pinning (not built yet) says so without raising an error', async () => {
    supabaseMessaging.fetchMessages.mockResolvedValue([]);
    const { useMessages } = require('../../../hooks/useMessages');
    const { result } = renderHook(() => useMessages(CONV));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => {
      await result.current.pinMessage('m-1');
    });
    expect(result.current.error).toBeNull();
    expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'info' }));
  });
});
