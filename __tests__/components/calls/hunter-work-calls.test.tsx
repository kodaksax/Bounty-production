/**
 * The Call button on the hunter's work screen. A hired hunter's job page
 * forwards here, so without a button here only the chat could start a call.
 * Mocks as hunter-work-story.test.tsx.
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import HunterWorkInProgressScreen from '../../../app/in-progress/[bountyId]/hunter/work-in-progress';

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
jest.mock('../../../hooks/useSafeBack', () => ({ useSafeBack: () => jest.fn(), FEED_FALLBACK: '/' }));
jest.mock('../../../hooks/use-chat-send-protection', () => ({
  useChatSendProtection: () => mockConfirm,
  useChatSendScope: jest.requireActual('../../../hooks/use-chat-send-protection').useChatSendScope,
}));
jest.mock('../../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
jest.mock('../../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'hunter' }));
jest.mock('../../../lib/services/bounty-service', () => ({
  bountyService: {
    getById: async () => ({
      id: 'b1', title: 'Garden cleanup', status: 'in_progress', amount: 20,
      user_id: 'poster', accepted_by: 'hunter', created_at: '2026-10-04T00:00:00Z',
    }),
  },
}));
jest.mock('../../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: async () => [{ id: 'r1', status: 'accepted' }] },
}));
jest.mock('../../../lib/services/message-service', () => ({
  messageService: {
    getConversations: async () => [{ id: 'c1', bountyId: 'b1' }],
    sendMessage: (...args: unknown[]) => mockSend(...args),
  },
}));
jest.mock('../../../lib/services/dispute-service', () => ({ disputeService: {} }));
jest.mock('../../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));

// ── Focus-first workspace dependencies ────────────────────────────────────
// The work screen now reads the resolved lifecycle for its copy; give it the
// real resolver's answer for this test's accepted, in-progress job.
jest.mock('../../../hooks/useBountyLifecycle', () => {
  const { resolveBountyLifecycle } = jest.requireActual('../../../lib/utils/bounty-lifecycle');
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
jest.mock('../../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'hunter' } } }) }));
jest.mock('../../../hooks/useJobStory', () => ({ useJobStory: () => ({ rows: [], status: 'ready', reload: jest.fn() }) }));
jest.mock('../../../hooks/useJobWorkspaceData', () => ({
  useJobConversation: () => ({ conversationId: null, lastFromOther: null, messages: [], messagesKnown: true, loaded: true, reload: mockReload }),
  useJobProblemRecords: () => ({ cancellation: null, dispute: null }),
}));
jest.mock('../../../lib/my-jobs/side-labels-store', () => ({ useWorksBothSides: () => false }));
jest.mock('../../../lib/services/focus-analytics', () => ({ trackWorkspacePrimaryTapped: jest.fn() }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));
jest.mock('../../../components/ui/skeleton-loaders', () => {
  const { Text } = require('react-native');
  return { HunterDashboardSkeleton: () => <Text testID="hunter-skeleton">Loading</Text> };
});
jest.mock('../../../components/ui/keyboard-avoiding', () => ({
  KeyboardAwareScrollView: ({ children }: { children: React.ReactNode }) => children,
  // WorkspaceLayout wraps the screen in this so the footer clears the keyboard.
  KeyboardAvoidingScreen: ({ children }: { children: React.ReactNode }) => children,
}));


let mockAvailability: any;
const mockArgs: unknown[][] = [];
const mockSheet: any[] = [];
jest.mock('../../../lib/calls/calls-flag', () => ({ useCallsEnabled: () => true }));
jest.mock('../../../hooks/useCallAvailability', () => ({
  useCallAvailability: (...args: unknown[]) => {
    mockArgs.push(args);
    return { availability: mockAvailability, loading: false, refresh: jest.fn() };
  },
}));
jest.mock('../../../components/calls/call-sheet', () => ({
  CallSheet: (props: any) => {
    mockSheet.push(props);
    return null;
  },
}));
jest.mock('../../../components/ReportModal', () => ({ ReportModal: () => null }));

// Array.prototype.at is outside the test tsconfig's lib.
const last = <T,>(items: T[]): T => items[items.length - 1];

it('a hired hunter can call the poster from here', async () => {
  mockAvailability = { allowed: true, reason: null, callerRole: 'hunter' };
  const screen = render(<HunterWorkInProgressScreen />);
  const button = await waitFor(() => screen.getByTestId('work-call-poster'));
  expect(last(mockArgs).slice(0, 2)).toEqual(['b1', 'poster']);
  expect(last(mockArgs)[2]).toContain('in_progress|hunter');
  fireEvent.press(button);
  expect(last(mockSheet)).toMatchObject({ visible: true, bountyId: 'b1', otherUserId: 'poster', otherName: 'Pat', entryPoint: 'job_page' });
});

it("no button while the job's money isn't held", async () => {
  mockAvailability = { allowed: false, reason: 'not_funded', callerRole: 'hunter' };
  const screen = render(<HunterWorkInProgressScreen />);
  await waitFor(() => expect(screen.getByTestId('workspace-pinned-top')).toBeTruthy());
  expect(screen.queryByTestId('work-call-poster')).toBeNull();
});
