import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

const mockBack = jest.fn();
const mockGetFullConversationWithUser = jest.fn();
const mockGetOrCreateConversation = jest.fn();
const mockGetMessages = jest.fn();
const mockMarkAsRead = jest.fn();
const mockSubscribeToMessages = jest.fn(() => jest.fn());
const mockFetchPairJobs = jest.fn();
let mockScreenProps: any = null;

// Live updates have their own tests; unmocked, this opens a real socket.
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  ...jest.requireActual('../../hooks/useRealtimeRefresh'),
  useRealtimeRefresh: jest.fn(),
}));
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ userId: 'other-user-id' }),
  useRouter: () => ({ back: mockBack }),
}));

jest.mock('app/tabs/full-chat-detail-screen', () => ({
  __esModule: true,
  default: (props: { conversation: { id: string } }) => {
    mockScreenProps = props;
    return <Text>{props.conversation.id}</Text>;
  },
}));

jest.mock('../../lib/services/message-service', () => ({
  messageService: {
    getFullConversationWithUser: (...args: any[]) => mockGetFullConversationWithUser(...args),
    getOrCreateConversation: (...args: any[]) => mockGetOrCreateConversation(...args),
    getMessages: (...args: any[]) => mockGetMessages(...args),
  },
}));

jest.mock('../../lib/services/supabase-messaging', () => ({
  markAsRead: (...args: any[]) => mockMarkAsRead(...args),
  subscribeToMessages: (...args: any[]) => mockSubscribeToMessages(...args),
}));

jest.mock('../../lib/services/pair-jobs', () => ({
  fetchPairJobs: (...args: any[]) => mockFetchPairJobs(...args),
}));

jest.mock('../../lib/utils/data-utils', () => ({
  getCurrentUserId: () => 'current-user-id',
}));

import UserConversationRoute from '../../app/tabs/messenger/user/[userId]';

describe('UserConversationRoute', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockScreenProps = null;
    mockFetchPairJobs.mockResolvedValue([]);
  });

  it('marks every backing conversation read and subscribes to every thread with them', async () => {
    mockGetFullConversationWithUser.mockResolvedValue({
      id: 'full-current-user-id-other-user-id',
      realConversationId: 'conv-new',
      backingConversationIds: ['conv-new', 'conv-old'],
      isGroup: false,
      name: 'Conversation',
      participantIds: ['current-user-id', 'other-user-id'],
      messages: [],
    });
    mockMarkAsRead.mockResolvedValue(undefined);

    render(<UserConversationRoute />);

    await waitFor(() =>
      expect(mockMarkAsRead).toHaveBeenCalledWith('conv-new', 'current-user-id')
    );
    expect(mockMarkAsRead).toHaveBeenCalledWith('conv-old', 'current-user-id');
    // Every thread: the screen sends to a job's thread, not to the newest one,
    // so it no longer covers "the primary" for the route.
    expect(mockSubscribeToMessages).toHaveBeenCalledTimes(2);
    expect(mockSubscribeToMessages).toHaveBeenCalledWith('conv-new', expect.any(Function));
    expect(mockSubscribeToMessages).toHaveBeenCalledWith('conv-old', expect.any(Function));
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    expect(mockGetMessages).not.toHaveBeenCalled();
  });

  it('hands the screen each job thread with whether it is live, and the plain ones', async () => {
    mockGetFullConversationWithUser.mockResolvedValue({
      id: 'full-current-user-id-other-user-id',
      realConversationId: 'dry-thread',
      backingConversationIds: ['dry-thread', 'tap-thread', 'dm'],
      threads: [
        { id: 'dry-thread', bountyId: 'dry', createdAt: '2026-11-25T00:12:32Z' },
        { id: 'tap-thread', bountyId: 'tap', createdAt: '2026-11-25T00:12:33Z' },
        { id: 'dm', bountyId: null, createdAt: '2026-11-01T00:00:00Z' },
      ],
      isGroup: false,
      name: 'Conversation',
      participantIds: ['current-user-id', 'other-user-id'],
      messages: [],
    });
    mockFetchPairJobs.mockResolvedValue([
      { bountyId: 'dry', title: 'Pick up my dry cleaning', status: 'in_progress', acceptedBy: 'current-user-id', posterId: 'other-user-id', createdAt: '2026-11-24T11:00:00Z' },
      { bountyId: 'tap', title: 'Fix a dripping kitchen tap', status: 'completed', acceptedBy: 'current-user-id', posterId: 'other-user-id', createdAt: '2026-11-24T10:00:00Z' },
    ]);
    render(<UserConversationRoute />);
    await waitFor(() => expect(mockScreenProps).not.toBeNull());
    expect(mockFetchPairJobs).toHaveBeenCalledWith(['dry', 'tap']);
    expect(mockScreenProps.jobThreads).toEqual([
      { conversationId: 'dry-thread', bountyId: 'dry', title: 'Pick up my dry cleaning', live: true, jobCreatedAt: '2026-11-24T11:00:00Z' },
      { conversationId: 'tap-thread', bountyId: 'tap', title: 'Fix a dripping kitchen tap', live: false, jobCreatedAt: '2026-11-24T10:00:00Z' },
    ]);
    expect(mockScreenProps.plainThreads).toEqual([{ conversationId: 'dm', createdAt: '2026-11-01T00:00:00Z' }]);
  });

  it('a failed job read is a failed load, never "no live jobs"', async () => {
    mockGetFullConversationWithUser.mockResolvedValue({
      id: 'full',
      realConversationId: 'dry-thread',
      backingConversationIds: ['dry-thread'],
      threads: [{ id: 'dry-thread', bountyId: 'dry', createdAt: null }],
      isGroup: false,
      name: 'Conversation',
      participantIds: ['current-user-id', 'other-user-id'],
      messages: [],
    });
    mockFetchPairJobs.mockRejectedValue(new Error('offline'));
    const ui = render(<UserConversationRoute />);
    await waitFor(() => expect(ui.getByText('Unable to load conversation')).toBeTruthy());
    expect(ui.getByText('Back to messages')).toBeTruthy();
    expect(mockScreenProps).toBeNull();
  });

  it('a failed read of their conversations is an error with Try again, never a new pair-only thread', async () => {
    // Treating the failure as "no conversation yet" opened the pair-only
    // thread, which isn't tied to a job: the next message could go to the
    // wrong job's thread.
    mockGetFullConversationWithUser.mockRejectedValueOnce(new Error('Network request failed'));
    const ui = render(<UserConversationRoute />);

    await waitFor(() => expect(ui.getByText('Unable to load conversation')).toBeTruthy());
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    expect(mockScreenProps).toBeNull();

    mockGetFullConversationWithUser.mockResolvedValueOnce({
      id: 'full',
      realConversationId: 'conv-new',
      backingConversationIds: ['conv-new'],
      isGroup: false,
      name: 'Conversation',
      participantIds: ['current-user-id', 'other-user-id'],
      messages: [],
    });
    fireEvent.press(ui.getByText('Try again'));

    await waitFor(() => expect(mockScreenProps).not.toBeNull());
    expect(mockScreenProps.conversation.realConversationId).toBe('conv-new');
    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
  });

  it('opens a new conversation only when the read confirms they share none', async () => {
    mockGetFullConversationWithUser.mockResolvedValue(null);
    mockGetOrCreateConversation.mockResolvedValue({
      id: 'conv-created',
      isGroup: false,
      name: 'Conversation',
      participantIds: ['current-user-id', 'other-user-id'],
    });
    mockGetMessages.mockResolvedValue([]);

    render(<UserConversationRoute />);

    await waitFor(() => expect(mockScreenProps).not.toBeNull());
    expect(mockGetOrCreateConversation).toHaveBeenCalledTimes(1);
    expect(mockScreenProps.conversation.realConversationId).toBe('conv-created');
  });

  it('keeps the loaded conversation when a realtime refresh fails', async () => {
    const loaded = {
      id: 'full',
      realConversationId: 'job-thread',
      backingConversationIds: ['job-thread'],
      isGroup: false,
      name: 'Conversation',
      participantIds: ['current-user-id', 'other-user-id'],
      messages: [],
    };
    mockGetFullConversationWithUser.mockResolvedValueOnce(loaded);
    render(<UserConversationRoute />);
    await waitFor(() => expect(mockScreenProps).not.toBeNull());

    mockGetFullConversationWithUser.mockRejectedValueOnce(new Error('Network request failed'));
    const onMessage = (mockSubscribeToMessages.mock.calls[0] as any[])[1] as () => void;
    await act(async () => {
      onMessage();
    });

    expect(mockGetOrCreateConversation).not.toHaveBeenCalled();
    expect(mockScreenProps.conversation.realConversationId).toBe('job-thread');
  });
});
