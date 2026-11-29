/**
 * Thread per job (Whole-Job Test 2026-11-24): a job's chat is that job's own
 * thread. "Message Ana" opens THIS job's thread (never the pair's oldest
 * conversation), "Job ›" opens this job, and "Your other job with Ana ›"
 * opens the other job's own thread.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

let mockThread: any;
let mockParams: Record<string, string> = {};
const mockPush = jest.fn();
const mockJobThread = jest.fn();
const mockPairConversation = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
}));
jest.mock('../../hooks/useBountyThread', () => ({ useBountyThread: () => mockThread }));
jest.mock('../../hooks/useJobWorkspaceData', () => ({
  useHireTime: () => ({ at: null, loaded: true }),
  useJobConversation: () => ({
    loaded: true, messagesKnown: true, messages: [], lastFromOther: null, firstTalk: null,
    awaitingReplySince: null, conversationId: null, reload: jest.fn(),
  }),
  useClosedOffers: () => ({ names: [], ready: true }),
}));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'poster-1' }));
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: null }) }));
jest.mock('../../hooks/useAcceptFunding', () => ({
  useAcceptFunding: () => ({ gate: { active: false }, ensureFunded: jest.fn(), handleAcceptFailure: jest.fn() }),
}));
jest.mock('../../hooks/useAcceptRequest', () => ({ useAcceptRequest: () => ({ handleAcceptRequest: jest.fn() }) }));
jest.mock('../../hooks/useRejectRequest', () => ({ useRejectRequest: () => ({ handleRejectRequest: jest.fn() }) }));
jest.mock('../../hooks/useApplicationDecisionVisit', () => ({
  useApplicationDecisionVisit: () => ({ markEngaged: jest.fn() }),
}));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ refreshFromApi: jest.fn() }) }));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/services/application-withdrawal', () => ({
  discardApplication: jest.fn(),
  withdrawApplication: jest.fn(),
}));
jest.mock('../../lib/services/bounty-request-service', () => ({ bountyRequestService: { getAll: jest.fn() } }));
jest.mock('../../lib/services/supabase-messaging', () => ({
  getOrCreateJobThread: (...a: unknown[]) => mockJobThread(...a),
  getOrCreateConversation: (...a: unknown[]) => mockPairConversation(...a),
}));
jest.mock('../../lib/utils/hunter-hidden-bounties', () => ({ hideBountyForHunter: jest.fn() }));
jest.mock('../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../components/accept-funding-gate', () => ({ AcceptFundingGate: () => null }));
jest.mock('../../components/bounty-inbox/interactive-message-card', () => ({ InteractiveMessageCard: () => null }));
jest.mock('../../components/bounty-inbox/submit-work-sheet', () => ({ SubmitWorkSheet: () => null }));
jest.mock('../../components/poster-review-modal', () => ({ PosterReviewModal: () => null }));
jest.mock('../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));
jest.mock('../../components/ui/screen-loader', () => ({ ScreenLoader: () => null }));
// Render only what the route hands the chat: the banner and the composer slot.
jest.mock('../../app/tabs/chat-detail-screen', () => ({
  ChatDetailScreen: ({ topBanner, composerOverride }: { topBanner: React.ReactNode; composerOverride?: React.ReactNode }) => (
    <>
      {topBanner}
      {composerOverride}
    </>
  ),
}));

import BountyThreadRoute from '../../app/tabs/bounty-thread/[bountyId]';

function hiredThread(over: Record<string, unknown> = {}) {
  return {
    bounty: { id: 'tap', status: 'in_progress', title: 'Fix a dripping kitchen tap', amount: 60, poster_id: 'poster-1', accepted_by: 'h1' },
    request: { id: 'r1', bounty_id: 'tap', hunter_id: 'h1', status: 'accepted' },
    submission: null,
    counterpart: { id: 'h1', name: 'Ana', avatar: null },
    pendingOfferCount: null,
    events: [],
    hasActiveDispute: false,
    dispute: null,
    cancellation: null,
    // No thread for this job yet, so the screen offers "Message Ana".
    conversation: null,
    setConversation: jest.fn(),
    loading: false,
    error: null,
    refresh: jest.fn(),
    otherJobs: [],
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockParams = { bountyId: 'tap', role: 'poster', with: 'h1' };
});

it('"Message Ana" opens this job’s own thread, never the pair’s conversation', async () => {
  mockThread = hiredThread();
  mockJobThread.mockResolvedValue({ id: 'tap-thread', bountyId: 'tap' });
  render(<BountyThreadRoute />);
  fireEvent.press(screen.getByLabelText('Message Ana'));
  await waitFor(() => expect(mockJobThread).toHaveBeenCalledWith('poster-1', 'h1', 'tap'));
  expect(mockPairConversation).not.toHaveBeenCalled();
  await waitFor(() => expect(mockThread.setConversation).toHaveBeenCalledWith({ id: 'tap-thread', bountyId: 'tap' }));
});

it('"Job ›" opens this job', () => {
  mockThread = hiredThread();
  render(<BountyThreadRoute />);
  fireEvent.press(screen.getByLabelText('Open the job'));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/postings/[bountyId]', params: { bountyId: 'tap' } });
});

it('"Your other job with Ana ›" opens the other job’s own thread', () => {
  mockThread = hiredThread({ otherJobs: [{ bountyId: 'dry', title: 'Pick up my dry cleaning', role: 'poster' }] });
  render(<BountyThreadRoute />);
  expect(screen.getByText('Your other job with Ana')).toBeTruthy();
  fireEvent.press(screen.getByLabelText('Open the conversation about Pick up my dry cleaning'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/tabs/bounty-thread/[bountyId]',
    params: { bountyId: 'dry', role: 'poster', with: 'h1' },
  });
});

it('a helper’s link to another job opens it on the helper side', () => {
  mockParams = { bountyId: 'tap', role: 'hunter' };
  mockThread = hiredThread({ otherJobs: [{ bountyId: 'dry', title: 'Pick up my dry cleaning', role: 'hunter' }] });
  render(<BountyThreadRoute />);
  fireEvent.press(screen.getByLabelText('Open the conversation about Pick up my dry cleaning'));
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/tabs/bounty-thread/[bountyId]',
    params: { bountyId: 'dry', role: 'hunter' },
  });
});

it('with no other jobs, no link', () => {
  mockThread = hiredThread();
  render(<BountyThreadRoute />);
  expect(screen.queryByTestId('thread-other-jobs')).toBeNull();
});
