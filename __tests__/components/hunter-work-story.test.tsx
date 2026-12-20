/**
 * "The story so far" on the helper's work screen (H.7 / M.3), from the
 * server's event log (get_job_story). Before this the helper had no story.
 * Mocks as hunter-work-send-protection.test.tsx.
 */
import React from 'react';
import { act, render, waitFor } from '@testing-library/react-native';
import HunterWorkInProgressScreen from '../../app/in-progress/[bountyId]/hunter/work-in-progress';

const mockSend = jest.fn();
const mockConfirm = jest.fn();
const mockReload = jest.fn();
jest.mock('expo-router', () => ({
  useFocusEffect: jest.fn(),
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  // The shared Focus-first workspace layout wraps the screen in one.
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
  bountyService: {
    getById: async () => ({
      id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20,
      user_id: 'poster', accepted_by: 'hunter', created_at: '2026-10-04T00:00:00Z',
    }),
  },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: async () => [{ id: 'r1', status: 'accepted' }] },
}));
jest.mock('../../lib/services/message-service', () => ({
  messageService: {
    getConversations: async () => [{ id: 'c1', bountyId: 'b1' }],
    sendMessage: (...args: unknown[]) => mockSend(...args),
  },
}));
jest.mock('../../lib/services/dispute-service', () => ({ disputeService: {} }));
jest.mock('../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));

// ── Focus-first workspace dependencies ────────────────────────────────────
// The work screen now reads the resolved lifecycle for its copy; give it the
// real resolver's answer for this test's accepted, in-progress job.
jest.mock('../../hooks/useBountyLifecycle', () => {
  const { resolveBountyLifecycle } = jest.requireActual('../../lib/utils/bounty-lifecycle');
  const bounty = { id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20, user_id: 'poster', accepted_by: 'hunter' };
  const state = resolveBountyLifecycle({ bounty, role: 'hunter', viewerId: 'hunter', requestStatus: 'accepted' });
  const value = {
    bounty, role: 'hunter', state, otherParty: { id: 'poster', name: 'Pat', avatar: null }, applicationCount: 0,
    submission: null, requestStatus: 'accepted', requestRejectionSource: null, requestId: 'r1', hasDispute: false,
    disputeId: null, hasCancellationRequest: false, cancellationRequestedByRole: null, isLoading: false, error: null,
    notFound: false, refresh: async () => {},
  };
  return { useBountyLifecycle: () => value };
});
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'hunter' } } }) }));
let mockStoryStatus: 'idle' | 'loading' | 'ready' | 'failed' = 'ready';
let mockStoryRows: any[] = [];
jest.mock('../../hooks/useJobStory', () => ({ useJobStory: () => ({ rows: mockStoryRows, status: mockStoryStatus, reload: jest.fn() }) }));
jest.mock('../../hooks/useJobWorkspaceData', () => ({
  useJobConversation: () => ({ conversationId: null, lastFromOther: null, messages: [], messagesKnown: true, loaded: true, reload: mockReload }),
  useJobProblemRecords: () => ({ cancellation: null, dispute: null }),
}));
jest.mock('../../lib/my-jobs/side-labels-store', () => ({ useWorksBothSides: () => false }));
jest.mock('../../lib/services/focus-analytics', () => ({ trackWorkspacePrimaryTapped: jest.fn() }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));
jest.mock('../../components/ui/skeleton-loaders', () => {
  const { Text } = require('react-native');
  return { HunterDashboardSkeleton: () => <Text testID="hunter-skeleton">Loading</Text> };
});
jest.mock('../../components/ui/keyboard-avoiding', () => ({
  KeyboardAwareScrollView: ({ children }: { children: React.ReactNode }) => children,
  // WorkspaceLayout wraps the screen in this so the footer clears the keyboard.
  KeyboardAvoidingScreen: ({ children }: { children: React.ReactNode }) => children,
}));

const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
const row = (kind: string, daysAgo: number, extra: Record<string, unknown> = {}) => ({
  kind, at: at(daysAgo), actor: null, amount: null, revision: null, isEstimate: false, ...extra,
});
function storyText(screen: ReturnType<typeof render>) {
  const out: string[] = [];
  const walk = (n: any) => (typeof n === 'string' ? out.push(n) : (n?.children ?? []).forEach(walk));
  walk(screen.getByTestId('story-so-far'));
  return out.join(' | ');
}

beforeEach(() => {
  mockStoryStatus = 'ready';
  mockStoryRows = [];
});

describe("the helper's story so far", () => {
  it("shows what the server recorded, in the helper's words", async () => {
    mockStoryRows = [
      row('posted', 3, { actor: 'poster' }),
      row('offer', 2, { actor: 'you' }),
      row('chosen', 1, { actor: 'poster' }),
      row('paid_in', 1, { actor: 'poster', amount: 20 }),
    ];
    const screen = render(<HunterWorkInProgressScreen />);
    await waitFor(() => expect(screen.getByTestId('story-so-far')).toBeTruthy());
    expect(storyText(screen)).toContain('Pat posted the job');
    expect(storyText(screen)).toContain('You made an offer');
    expect(storyText(screen)).toContain('Pat chose you and paid $20 into Bounty');
  });

  it('only if the read failed: the job timestamps', async () => {
    mockStoryStatus = 'failed';
    const screen = render(<HunterWorkInProgressScreen />);
    await waitFor(() => expect(screen.getByTestId('story-so-far')).toBeTruthy());
    expect(storyText(screen)).toContain('Pat posted the job');
    expect(storyText(screen)).not.toContain('made an offer');
  });

  it('while the read is out: the skeleton, not the workspace', async () => {
    mockStoryStatus = 'loading';
    const screen = render(<HunterWorkInProgressScreen />);
    // Let the job, offer and conversation reads land; only the story is out.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.getByTestId('hunter-skeleton')).toBeTruthy();
    expect(screen.queryByTestId('hunter-workspace')).toBeNull();
    expect(screen.queryByTestId('story-so-far')).toBeNull();
  });
});
