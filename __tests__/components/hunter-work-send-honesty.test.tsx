/**
 * The helper's work screen (H.7) says "sent" only for what was sent, and a
 * failed load is a load that failed:
 *  - HUN-05: a progress update with no conversation yet opens this job's
 *    thread and sends there; it never says "posted" for an update that went
 *    nowhere.
 *  - MSG-01: a refused or offline-queued message is not shown as sent.
 *  - HUN-14: a failed lookup shows an error with Try again instead of sending
 *    the hired helper to another page.
 * Mocks as hunter-work-send-protection.test.tsx.
 */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
import HunterWorkInProgressScreen from '../../app/in-progress/[bountyId]/hunter/work-in-progress';

const mockSend = jest.fn();
const mockConfirm = jest.fn();
const mockReload = jest.fn();
const mockReplace = jest.fn();
const mockToast = jest.fn();
const mockGetById = jest.fn();
const mockGetAll = jest.fn();
const mockOpenThread = jest.fn();
const mockLifecycleRefresh = jest.fn();
let mockThreadId: string | null = null;

jest.mock('expo-router', () => ({
  useFocusEffect: jest.fn(),
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../hooks/useSafeBack', () => ({ useSafeBack: () => jest.fn(), FEED_FALLBACK: '/' }));
jest.mock('../../hooks/use-chat-send-protection', () => ({
  useChatSendProtection: () => mockConfirm,
  useChatSendScope: jest.requireActual('../../hooks/use-chat-send-protection').useChatSendScope,
}));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'hunter' }));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getById: (...args: unknown[]) => mockGetById(...args) },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: (...args: unknown[]) => mockGetAll(...args) },
}));
jest.mock('../../lib/services/message-service', () => ({
  messageService: {
    // The on-device list holds nothing for this job.
    getConversations: async () => [],
    sendMessage: (...args: unknown[]) => mockSend(...args),
  },
}));
jest.mock('../../lib/services/supabase-messaging', () => ({
  getOrCreateJobThread: (...args: unknown[]) => mockOpenThread(...args),
}));
jest.mock('../../lib/toast', () => ({ showToast: (...args: unknown[]) => mockToast(...args) }));
jest.mock('../../lib/services/dispute-service', () => ({ disputeService: {} }));
jest.mock('../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));
jest.mock('../../hooks/useBountyLifecycle', () => {
  const { resolveBountyLifecycle } = jest.requireActual('../../lib/utils/bounty-lifecycle');
  const bounty = { id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20, user_id: 'poster', accepted_by: 'hunter' };
  const state = resolveBountyLifecycle({ bounty, role: 'hunter', viewerId: 'hunter', requestStatus: 'accepted' });
  const value = {
    bounty, role: 'hunter', state, otherParty: { id: 'poster', name: 'Pat', avatar: null }, applicationCount: 0,
    submission: null, requestStatus: 'accepted', requestRejectionSource: null, requestId: 'r1', hasDispute: false,
    disputeId: null, hasCancellationRequest: false, cancellationRequestedByRole: null, isLoading: false, error: null,
    notFound: false, refresh: () => mockLifecycleRefresh(),
  };
  return { useBountyLifecycle: () => value };
});
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'hunter' } } }) }));
jest.mock('../../hooks/useJobStory', () => ({ useJobStory: () => ({ rows: [], status: 'failed', reload: jest.fn() }) }));
jest.mock('../../hooks/useJobWorkspaceData', () => ({
  useJobConversation: () => ({ conversationId: mockThreadId, lastFromOther: null, messages: [], messagesKnown: true, loaded: true, reload: mockReload }),
  useJobProblemRecords: () => ({ cancellation: null, dispute: null }),
}));
jest.mock('../../lib/my-jobs/side-labels-store', () => ({ useWorksBothSides: () => false }));
jest.mock('../../lib/services/focus-analytics', () => ({ trackWorkspacePrimaryTapped: jest.fn() }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));
jest.mock('../../components/ui/skeleton-loaders', () => ({ HunterDashboardSkeleton: () => null }));
jest.mock('../../components/ui/keyboard-avoiding', () => ({
  KeyboardAwareScrollView: ({ children }: { children: React.ReactNode }) => children,
  KeyboardAvoidingScreen: ({ children }: { children: React.ReactNode }) => children,
}));

const BOUNTY = {
  id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20,
  user_id: 'poster', accepted_by: 'hunter', created_at: '2026-10-04T00:00:00Z',
};

function toastMessages(): string[] {
  return mockToast.mock.calls.map(([t]) => t.message);
}

async function openProgressForm() {
  const screen = render(<HunterWorkInProgressScreen />);
  await waitFor(() => expect(screen.getByText('Add update')).toBeTruthy());
  fireEvent.press(screen.getByText('Add update'));
  fireEvent.changeText(screen.getByPlaceholderText('Describe your progress...'), 'Hedges trimmed');
  return screen;
}

beforeEach(() => {
  mockThreadId = null;
  mockSend.mockReset().mockResolvedValue({ message: { id: 'm1', status: 'sent' } });
  mockConfirm.mockReset().mockResolvedValue(true);
  mockReload.mockReset();
  mockReplace.mockReset();
  mockToast.mockReset();
  mockLifecycleRefresh.mockReset().mockResolvedValue(undefined);
  mockGetById.mockReset().mockResolvedValue(BOUNTY);
  mockGetAll.mockReset().mockResolvedValue([{ id: 'r1', status: 'accepted' }]);
  mockOpenThread.mockReset().mockResolvedValue({ id: 'thread-1' });
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

describe('progress update with no conversation yet (HUN-05)', () => {
  it("opens this job's thread with the poster and sends there before saying it was posted", async () => {
    const screen = await openProgressForm();
    await act(async () => fireEvent.press(screen.getByText('Post update')));
    expect(mockOpenThread).toHaveBeenCalledWith('hunter', 'poster', 'b1');
    expect(mockSend).toHaveBeenCalledWith('thread-1', '📋 Progress Update: Hedges trimmed', 'hunter');
    expect(toastMessages()).toContain('Progress update posted successfully!');
    expect(mockReload).toHaveBeenCalledTimes(1);
  });

  it('uses the job thread it already knows without opening another', async () => {
    mockThreadId = 'known-thread';
    const screen = await openProgressForm();
    await act(async () => fireEvent.press(screen.getByText('Post update')));
    expect(mockOpenThread).not.toHaveBeenCalled();
    expect(mockSend).toHaveBeenCalledWith('known-thread', '📋 Progress Update: Hedges trimmed', 'hunter');
  });

  it("can't reach the thread: no success, the text and form stay", async () => {
    mockOpenThread.mockRejectedValue(new Error('Network request failed'));
    const screen = await openProgressForm();
    await act(async () => fireEvent.press(screen.getByText('Post update')));
    expect(mockSend).not.toHaveBeenCalled();
    expect(toastMessages()).not.toContain('Progress update posted successfully!');
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
    expect(screen.getByPlaceholderText('Describe your progress...').props.value).toBe('Hedges trimmed');
  });
});

describe('send results that are not "sent" (MSG-01)', () => {
  it('a refused message shows why and keeps the text', async () => {
    mockSend.mockResolvedValue({ message: {}, error: 'Message is too long (max 5000 characters)' });
    const screen = await openProgressForm();
    await act(async () => fireEvent.press(screen.getByText('Post update')));
    expect(toastMessages()).toEqual(['Message is too long (max 5000 characters)']);
    expect(mockReload).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText('Describe your progress...').props.value).toBe('Hedges trimmed');
  });

  it('a message queued while offline says it will send later, never that it was posted', async () => {
    mockThreadId = 'known-thread';
    mockSend.mockResolvedValue({ message: { id: 'temp-1', status: 'sending' } });
    const screen = await openProgressForm();
    await act(async () => fireEvent.press(screen.getByText('Post update')));
    expect(toastMessages()).toEqual(["You're offline. It will send when you're back online."]);
    expect(screen.queryByPlaceholderText('Describe your progress...')).toBeNull();
  });

  it('nothing back from the send is a failure', async () => {
    mockSend.mockResolvedValue(undefined);
    const screen = await openProgressForm();
    await act(async () => fireEvent.press(screen.getByText('Post update')));
    expect(toastMessages()).not.toContain('Progress update posted successfully!');
    expect(screen.getByPlaceholderText('Describe your progress...').props.value).toBe('Hedges trimmed');
  });

  it('a connection dropped mid-send is "not confirmed", never "posted", and keeps the text', async () => {
    mockThreadId = 'known-thread';
    mockSend.mockRejectedValue(new Error('Network request failed'));
    const screen = await openProgressForm();
    await act(async () => fireEvent.press(screen.getByText('Post update')));
    expect(toastMessages()).not.toContain('Progress update posted successfully!');
    expect(Alert.alert).toHaveBeenCalledWith(
      'Not confirmed',
      "We couldn't confirm it was sent. Check the chat before sending it again.",
      expect.any(Array)
    );
    expect(screen.getByPlaceholderText('Describe your progress...').props.value).toBe('Hedges trimmed');
  });
});

describe('a failed load (HUN-14)', () => {
  it('a failed application lookup shows Try again instead of redirecting the hired helper', async () => {
    mockGetAll.mockRejectedValueOnce(new Error('Network request failed'));
    const screen = render(<HunterWorkInProgressScreen />);
    await waitFor(() => expect(screen.getByText("We couldn't load this job")).toBeTruthy());
    expect(mockGetAll).toHaveBeenCalledWith(expect.objectContaining({ throwOnError: true }));
    expect(mockReplace).not.toHaveBeenCalled();

    await act(async () => fireEvent.press(screen.getByText('Try again')));
    expect(mockGetAll).toHaveBeenCalledTimes(2);
    expect(mockLifecycleRefresh).toHaveBeenCalled();
    await waitFor(() => expect(screen.getByText('Add update')).toBeTruthy());
  });

  it('a job that could not be read is never shown as not found', async () => {
    mockGetById.mockResolvedValue(null);
    const screen = render(<HunterWorkInProgressScreen />);
    await waitFor(() => expect(screen.getByText("We couldn't load this job")).toBeTruthy());
    expect(screen.queryByText(/not found/i)).toBeNull();
    expect(mockReplace).not.toHaveBeenCalled();
  });
});
