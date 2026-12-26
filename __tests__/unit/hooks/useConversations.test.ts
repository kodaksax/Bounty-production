import { act, renderHook, waitFor } from '@testing-library/react-native';
import { useConversations } from '../../../hooks/useConversations';
import { CACHE_KEYS } from '../../../lib/services/cached-data-service';
import * as supabaseMessaging from '../../../lib/services/supabase-messaging';
import * as dataUtils from '../../../lib/utils/data-utils';

// Mock the dependencies
jest.mock('../../../lib/services/supabase-messaging');
jest.mock('../../../lib/utils/data-utils');

describe('useConversations', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should set loading to false when no valid user', async () => {
    // Mock no valid user (fallback ID)
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('00000000-0000-0000-0000-000000000001');

    const { result } = renderHook(() => useConversations());

    // Wait for the effect to run - loading should become false quickly
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Conversations should be empty
    expect(result.current.conversations).toEqual([]);
  });

  it('should fetch conversations when valid user exists', async () => {
    const mockUserId = 'valid-user-id';
    const mockConversations = [
      { id: '1', name: 'Test Conversation', lastMessage: 'Hello', updatedAt: new Date().toISOString() },
    ];

    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue(mockUserId);
    (supabaseMessaging.fetchConversations as jest.Mock).mockResolvedValue(mockConversations);
    (supabaseMessaging.subscribeToConversations as jest.Mock).mockReturnValue(() => {});

    const { result } = renderHook(() => useConversations());

    // Initially loading should be true
    expect(result.current.loading).toBe(true);

    // Wait for the fetch to complete
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Conversations should be populated
    expect(result.current.conversations).toEqual(mockConversations);
    // A failed read must throw, not come back as an empty inbox.
    expect(supabaseMessaging.fetchConversations).toHaveBeenCalledWith(mockUserId, {
      throwOnError: true,
    });
  });

  it('should handle fetch errors gracefully', async () => {
    const mockUserId = 'valid-user-id';
    const mockError = new Error('Failed to fetch');

    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue(mockUserId);
    (supabaseMessaging.fetchConversations as jest.Mock).mockRejectedValue(mockError);
    (supabaseMessaging.subscribeToConversations as jest.Mock).mockReturnValue(() => {});

    const { result } = renderHook(() => useConversations());

    // Wait for the fetch to complete
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
    });

    // Plain-language copy, not the raw error text
    await waitFor(() => expect(result.current.error).toBeTruthy());
    expect(result.current.error).toBe(
      "We couldn't load your messages. Check your connection and try again."
    );
  });

  it('puts the unread badge back when marking a conversation read fails', async () => {
    const mockUserId = 'mark-read-user';
    const unread = [{ id: 'c-1', name: 'Chat', unread: 3, updatedAt: new Date().toISOString() }];

    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue(mockUserId);
    // A fresh array per read, as the server returns.
    (supabaseMessaging.fetchConversations as jest.Mock).mockImplementation(async () =>
      unread.map(c => ({ ...c }))
    );
    (supabaseMessaging.subscribeToConversations as jest.Mock).mockReturnValue(() => {});
    (supabaseMessaging.markAsRead as jest.Mock).mockRejectedValue(new Error('offline'));

    const { result } = renderHook(() => useConversations());
    await waitFor(() => expect(result.current.totalUnreadCount).toBe(3));
    const callsBefore = (supabaseMessaging.fetchConversations as jest.Mock).mock.calls.length;

    await act(async () => {
      await result.current.markAsRead('c-1');
    });

    expect((supabaseMessaging.fetchConversations as jest.Mock).mock.calls.length).toBeGreaterThan(
      callsBefore
    );
    await waitFor(() => expect(result.current.totalUnreadCount).toBe(3));
  });

  it('listens to the loaded conversations, and catches up when a chat is added', async () => {
    const chat = (id: string) => ({ id, name: id, updatedAt: new Date().toISOString() });
    let onInboxChange = () => {};
    (dataUtils.getCurrentUserId as jest.Mock).mockReturnValue('rows-user');
    (supabaseMessaging.fetchConversations as jest.Mock).mockResolvedValue([chat('b'), chat('a')]);
    (supabaseMessaging.subscribeToConversations as jest.Mock).mockImplementation((_id, cb) => {
      onInboxChange = cb;
      return () => {};
    });
    const rows = supabaseMessaging.subscribeToConversationRows as jest.Mock;

    renderHook(() => useConversations());
    await waitFor(() => expect(rows).toHaveBeenCalledTimes(1));
    expect(rows).toHaveBeenLastCalledWith(['a', 'b'], expect.any(Function), {
      catchUpOnJoin: false,
    });

    // The same chats in another order: nothing to resubscribe.
    (supabaseMessaging.fetchConversations as jest.Mock).mockResolvedValue([chat('a'), chat('b')]);
    await act(async () => onInboxChange());
    expect(rows).toHaveBeenCalledTimes(1);

    (supabaseMessaging.fetchConversations as jest.Mock).mockResolvedValue([
      chat('c'),
      chat('a'),
      chat('b'),
    ]);
    await act(async () => onInboxChange());
    await waitFor(() => expect(rows).toHaveBeenCalledTimes(2));
    expect(rows).toHaveBeenLastCalledWith(['a', 'b', 'c'], expect.any(Function), {
      catchUpOnJoin: true,
    });
  });

  it('uses a per-user cache key so conversations cannot leak across accounts', () => {
    // Regression test for "Staging inbox dataleak": the conversations cache key
    // must include the user id so a different user logging in (without a cold
    // restart) cannot read another user's cached inbox.
    expect(typeof CACHE_KEYS.CONVERSATIONS_LIST).toBe('function');

    const userAKey = CACHE_KEYS.CONVERSATIONS_LIST('user-a');
    const userBKey = CACHE_KEYS.CONVERSATIONS_LIST('user-b');

    expect(userAKey).toContain('user-a');
    expect(userBKey).toContain('user-b');
    expect(userAKey).not.toBe(userBKey);
  });
});
