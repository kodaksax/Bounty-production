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
const mockReplace = jest.fn();
const mockGetById = jest.fn();
const mockGetAllRequests = jest.fn();
const mockJobThread = jest.fn();
const mockPairConversation = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: jest.fn() }),
}));
// The job chat now imports the call sheet (components/calls), whose PosterSheet reads safe-area insets.
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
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
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: null, isLoading: false }) }));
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
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: (...a: unknown[]) => mockGetAllRequests(...a) },
}));
jest.mock('../../lib/services/bounty-service', () => ({ bountyService: { getById: (...a: unknown[]) => mockGetById(...a) } }));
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

import { NavigationContext } from 'expo-router/react-navigation';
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

// ── Whole-Job Test rerun (2026-11-29) ─────────────────────────────────────
describe('a link without ?role', () => {
  const job = { id: 'tap', status: 'in_progress', title: 'Fix a dripping kitchen tap', amount: 60, poster_id: 'poster-1', user_id: 'poster-1', accepted_by: 'h1' };

  it("opens the poster's side for the poster (not the helper's), with the hired helper", async () => {
    mockParams = { bountyId: 'tap' };
    mockGetById.mockResolvedValue(job);
    render(<BountyThreadRoute />);
    await waitFor(() =>
      expect(mockReplace).toHaveBeenCalledWith({
        pathname: '/tabs/bounty-thread/[bountyId]',
        params: { bountyId: 'tap', role: 'poster', with: 'h1' },
      })
    );
    expect(mockGetAllRequests).not.toHaveBeenCalled();
  });

  it('sends someone who is not a party to the job router', async () => {
    mockParams = { bountyId: 'tap' };
    mockGetById.mockResolvedValue({ ...job, poster_id: 'someone', user_id: 'someone', accepted_by: 'h1' });
    mockGetAllRequests.mockResolvedValue([]);
    render(<BountyThreadRoute />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith({ pathname: '/bounty/[id]', params: { id: 'tap' } }));
  });

  it('asks which side when the job cannot be read', async () => {
    mockParams = { bountyId: 'tap' };
    mockGetById.mockRejectedValue(new Error('offline'));
    render(<BountyThreadRoute />);
    expect(await screen.findByTestId('thread-role-picker')).toBeTruthy();
    fireEvent.press(screen.getByTestId('thread-role-poster'));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/tabs/bounty-thread/[bountyId]', params: { bountyId: 'tap', role: 'poster' } });
  });
});

describe('"Job ›" when the chat was opened from the job page', () => {
  it('goes back to that job page instead of stacking a second one', () => {
    mockThread = hiredThread();
    const dispatch = jest.fn();
    const rootState = {
      index: 2,
      routes: [{ name: 'tabs' }, { name: 'postings/[bountyId]', params: { bountyId: 'tap' } }, { name: 'tabs' }],
    };
    const navigation: any = { getParent: () => ({ getState: () => rootState, dispatch }) };
    render(
      <NavigationContext.Provider value={navigation}>
        <BountyThreadRoute />
      </NavigationContext.Provider>
    );
    fireEvent.press(screen.getByLabelText('Open the job'));
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'POP', payload: { count: 1 } }));
    expect(mockPush).not.toHaveBeenCalled();
  });
});
