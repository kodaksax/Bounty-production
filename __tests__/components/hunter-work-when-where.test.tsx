/**
 * Where and when, on the hired helper's work screen (#1166, #1172).
 *
 * The screen read only the free-text `timeline`, which the composer always
 * stores empty, so the person hired for the job never saw its time. And the
 * address was plain text. Mocks as hunter-work-story.test.tsx.
 */
import React from 'react';
import { render } from '@testing-library/react-native';
import HunterWorkInProgressScreen from '../../app/in-progress/[bountyId]/hunter/work-in-progress';
import { schedulePresetToDates } from '../../lib/utils/schedule-utils';

const mockSend = jest.fn();
const mockConfirm = jest.fn();
const mockReload = jest.fn();
let mockJob: Record<string, unknown> = {};
let mockExact: { location: string | null; unit: string | null; latitude: number | null; longitude: number | null } | null = null;
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useFocusEffect: jest.fn(),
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
  ...jest.requireActual('../../hooks/useBountyExactLocation'),
  useBountyExactLocation: () => ({ exact: mockExact, isLoading: false }),
}));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'hunter' }));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: {
    getById: async () => ({
      id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20,
      user_id: 'poster', accepted_by: 'hunter', created_at: '2026-10-04T00:00:00Z', ...mockJob,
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
jest.mock('../../hooks/useJobStory', () => ({ useJobStory: () => ({ rows: [], status: 'ready', reload: jest.fn() }) }));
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


beforeEach(() => {
  mockJob = {};
  mockExact = null;
});

const open = async () => {
  const screen = render(<HunterWorkInProgressScreen />);
  await screen.findByTestId('hunter-more');
  return screen;
};

describe('when the job is', () => {
  it("shows the day the poster chose, with the composer's empty timeline", async () => {
    const { startDate, endDate } = schedulePresetToDates('tomorrow');
    mockJob = { schedule_type: 'scheduled', start_date: startDate, end_date: endDate, timeline: '' };
    const when = (await open()).getByTestId('work-when');
    expect(when.props.accessibilityLabel).toBe('When: Tomorrow');
  });

  it('still shows the note on a job from before the schedule existed', async () => {
    mockJob = { timeline: 'Saturday morning' };
    expect((await open()).getByText('Saturday morning')).toBeTruthy();
  });

  it('shows nothing when no time was given', async () => {
    mockJob = { timeline: '' };
    expect((await open()).queryByTestId('work-when')).toBeNull();
  });
});

describe('where the job is', () => {
  it('the exact address opens in maps and can be copied', async () => {
    mockJob = { location: 'Boston, MA', work_type: 'in_person' };
    mockExact = { location: '55 Elm Street, Boston, MA', unit: 'Apt 4B', latitude: null, longitude: null };
    const screen = await open();
    expect(screen.getByTestId('job-address-open').props.accessibilityLabel).toBe('55 Elm Street, Boston, MA, Apt 4B');
    expect(screen.getByTestId('job-address-copy')).toBeTruthy();
    // The city label gives way to it, rather than sitting beside it.
    expect(screen.queryByText('Boston, MA')).toBeNull();
  });

  it('a city label alone is not offered as somewhere to navigate to', async () => {
    mockJob = { location: 'Boston, MA', work_type: 'in_person' };
    const screen = await open();
    expect(screen.getByText('Boston, MA')).toBeTruthy();
    expect(screen.queryByTestId('job-address-open')).toBeNull();
  });
});
