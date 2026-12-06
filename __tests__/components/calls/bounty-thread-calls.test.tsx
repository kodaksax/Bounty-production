/**
 * Calls in the job chat (app/tabs/bounty-thread/[bountyId].tsx): the phone
 * icon in the header, for a hired job. The chat itself is mocked to draw
 * only its header and timeline items.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../../lib/themes/lightTheme';

let mockThread: any;
let mockRole = 'poster';
let mockFlag = true;
let mockAvailability: any = { allowed: true, reason: null, callerRole: 'poster' };
const mockSheetProps: any[] = [];

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => (mockRole === 'poster' ? { bountyId: 'b1', role: 'poster', with: 'h1' } : { bountyId: 'b1', role: 'hunter' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../../hooks/useBountyThread', () => ({ useBountyThread: () => mockThread }));
jest.mock('../../../hooks/useJobWorkspaceData', () => ({
  useHireTime: () => ({ at: null, loaded: true }),
  useJobConversation: () => ({ loaded: true, messagesKnown: true, messages: [], lastFromOther: null, firstTalk: null, awaitingReplySince: null, conversationId: null, reload: jest.fn() }),
  useClosedOffers: () => ({ names: [], ready: true }),
}));
jest.mock('../../../hooks/useValidUserId', () => ({ useValidUserId: () => (mockRole === 'poster' ? 'poster-1' : 'h1') }));
jest.mock('../../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: null }) }));
jest.mock('../../../hooks/useAcceptFunding', () => ({
  useAcceptFunding: () => ({ gate: { active: false }, ensureFunded: jest.fn(), handleAcceptFailure: jest.fn() }),
}));
jest.mock('../../../hooks/useAcceptRequest', () => ({ useAcceptRequest: () => ({ handleAcceptRequest: jest.fn() }) }));
jest.mock('../../../hooks/useRejectRequest', () => ({ useRejectRequest: () => ({ handleRejectRequest: jest.fn() }) }));
jest.mock('../../../hooks/useApplicationDecisionVisit', () => ({ useApplicationDecisionVisit: () => ({ markEngaged: jest.fn() }) }));
jest.mock('../../../lib/wallet-context', () => ({ useWallet: () => ({ refreshFromApi: jest.fn() }) }));
jest.mock('../../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../../lib/services/application-withdrawal', () => ({ discardApplication: jest.fn(), withdrawApplication: jest.fn() }));
jest.mock('../../../lib/services/bounty-request-service', () => ({ bountyRequestService: { getAll: jest.fn() } }));
jest.mock('../../../lib/services/supabase-messaging', () => ({}));
jest.mock('../../../lib/utils/hunter-hidden-bounties', () => ({ hideBountyForHunter: jest.fn() }));
jest.mock('../../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../../components/accept-funding-gate', () => ({ AcceptFundingGate: () => null }));
jest.mock('../../../components/bounty-inbox/interactive-message-card', () => ({ InteractiveMessageCard: () => null }));
jest.mock('../../../components/bounty-inbox/submit-work-sheet', () => ({ SubmitWorkSheet: () => null }));
jest.mock('../../../components/poster-review-modal', () => ({ PosterReviewModal: () => null }));
jest.mock('../../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));
jest.mock('../../../components/ui/screen-loader', () => ({ ScreenLoader: () => null }));
jest.mock('../../../app/tabs/chat-detail-screen', () => ({
  ChatDetailScreen: ({ headerRight, timelineItems }: { headerRight: React.ReactNode; timelineItems?: { id: string; render: () => React.ReactNode }[] }) => (
    <>
      {headerRight}
      {(timelineItems ?? []).map((t) => (
        <React.Fragment key={t.id}>{t.render()}</React.Fragment>
      ))}
    </>
  ),
}));

// Calls: the flag and the server's answer are the inputs.
jest.mock('../../../lib/calls/calls-flag', () => ({ useCallsEnabled: () => mockFlag }));
jest.mock('../../../hooks/useCallAvailability', () => ({
  useCallAvailability: (b: string | null, o: string | null) => ({
    availability: b && o ? mockAvailability : null,
    loading: false,
    refresh: jest.fn(),
  }),
}));
jest.mock('../../../components/calls/call-sheet', () => ({
  CallSheet: (props: any) => {
    mockSheetProps.push(props);
    return null;
  },
}));
jest.mock('../../../components/ReportModal', () => ({ ReportModal: () => null }));

import BountyThreadRoute from '../../../app/tabs/bounty-thread/[bountyId]';

function hiredThread() {
  return {
    bounty: { id: 'b1', status: 'in_progress', title: 'Clear the garage', amount: 60, poster_id: 'poster-1', accepted_by: 'h1' },
    request: { id: 'r1', bounty_id: 'b1', hunter_id: 'h1', status: 'accepted' },
    submission: null,
    counterpart: { id: mockRole === 'poster' ? 'h1' : 'poster-1', name: mockRole === 'poster' ? 'Ana Lopez' : 'Lee Smith', avatar: null },
    pendingOfferCount: 0,
    events: [],
    hasActiveDispute: false,
    dispute: null,
    cancellation: null,
    conversation: { id: 'c1' },
    setConversation: jest.fn(),
    loading: false,
    error: null,
    refresh: jest.fn(),
    otherJobs: [],
  };
}

beforeEach(() => {
  mockRole = 'poster';
  mockFlag = true;
  mockAvailability = { allowed: true, reason: null, callerRole: 'poster' };
  mockSheetProps.length = 0;
  mockThread = hiredThread();
});

it('poster: a phone icon to call the hired helper, by first name', () => {
  render(<BountyThreadRoute />);
  const button = screen.getByTestId('thread-call-button');
  expect(button.props.accessibilityLabel).toBe('Call Ana');
  fireEvent.press(button);
  const last = mockSheetProps[mockSheetProps.length - 1];
  expect(last).toMatchObject({ visible: true, bountyId: 'b1', otherUserId: 'h1', otherName: 'Ana', entryPoint: 'thread_header' });
});

it('helper: the same icon calls the poster', () => {
  mockRole = 'hunter';
  mockThread = hiredThread();
  render(<BountyThreadRoute />);
  fireEvent.press(screen.getByTestId('thread-call-button'));
  expect(mockSheetProps[mockSheetProps.length - 1]).toMatchObject({ otherUserId: 'poster-1', otherName: 'Lee' });
});

it('no icon before the hire, or with the flag off', () => {
  mockAvailability = { allowed: false, reason: 'not_hired', callerRole: 'poster' };
  const first = render(<BountyThreadRoute />);
  expect(screen.queryByTestId('thread-call-button')).toBeNull();
  first.unmount();
  mockAvailability = { allowed: true, reason: null, callerRole: 'poster' };
  mockFlag = false;
  render(<BountyThreadRoute />);
  expect(screen.queryByTestId('thread-call-button')).toBeNull();
});

it("no icon before the job's money is held", () => {
  mockAvailability = { allowed: false, reason: 'not_funded', callerRole: 'poster' };
  render(<BountyThreadRoute />);
  expect(screen.queryByTestId('thread-call-button')).toBeNull();
});
