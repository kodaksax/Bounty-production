/**
 * Senior-first poster audit ("The Garage Test", 2026-11-14): the poster's job
 * page fixes.
 *
 *  1. "Contact support" opens the real support form with the job attached,
 *     not the Post-a-Bounty composer at /tabs/need-help-screen.
 *  2. The Payment card claims money is held only when the server says it is.
 *     An unhired pay-when-you-choose job says "You haven't paid anything yet",
 *     and the poster is never named as the one who gets paid.
 *  3. "Review & release payment" opens PosterReviewModal, with its own
 *     warning and two-step pay confirmation, instead of review-and-verify's one-tap
 *     release. Nothing is released by opening it.
 *  6. "Leave a review" opens the rating step, not the payout receipt, and not
 *     twice for the same hunter. A rating_reminder (?openReview=true) does the same.
 *  8. "Cancel and refund" only when money was collected; otherwise "Take
 *     this job down". Both run the same cancel service.
 *
 * QA follow-ups (2026-11-15):
 *  A. If the funding read fails, getBountyFundingRequirement answers "already
 *     funded". On an at_accept job that is re-read and shown as unknown, never
 *     as paid. The take-down still acts on planCancelRefund's plan, unchanged.
 *  C. The Applications card says how paying works only when it's known.
 *  D. The take-down confirmation and result match "Take this job down".
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';
import { FOCUS_POLICY } from '../../lib/constants/focus-policy';
import { resolveBountyLifecycle } from '../../lib/utils/bounty-lifecycle';
import { lightTheme } from '../../lib/themes/lightTheme';

let mockBounty: any;
let mockLifecycleArgs: Record<string, unknown> = {};
let mockSubmission: Record<string, unknown> | null = null;
let mockOtherParty: { id: string | null; name: string | null; avatar: string | null };
let mockParams: Record<string, string> = { bountyId: 'b1' };
const mockReplace = jest.fn();
const mockBack = jest.fn();
let mockApplicationCount = 0;
// E2E-01: the reads the stage waits for, beyond the lifecycle.
let mockApplicantsReady = true;
// The offers themselves, for the one-person-at-a-time view (step 2).
let mockApplicants: any[] = [];
let mockLiveChanges = 0;
const mockReloadApplicants = jest.fn();
let mockDepositChecked = true;
// E2E-04/05: the hire banner and the reads the hired stage waits for.
let mockHireBannerName: string | null = null;
const mockDismissBanner = jest.fn();
let mockHireLoaded = true;
let mockHireAt: string | null = null;
let mockConversationLoaded = true;
// The event-log story (get_job_story) read.
let mockStoryStatus: 'idle' | 'loading' | 'ready' | 'failed' = 'ready';
let mockStoryRows: any[] = [];
const mockFundingRequirement = jest.fn();
const mockPush = jest.fn();
const mockPlan = jest.fn();
const mockCancel = jest.fn();
const mockHasRated = jest.fn();
const mockApproveAndRelease = jest.fn();
const mockRefresh = jest.fn();

jest.mock('expo-image', () => ({ Image: () => null }));
// The latest focus callback, so a test can "come back" to the page.
let mockFocusCallback: (() => void) | null = null;
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: mockBack, canGoBack: () => true }),
  useFocusEffect: (cb: () => void) => {
    const { useEffect } = require('react');
    useEffect(() => {
      mockFocusCallback = cb;
      cb();
    }, [cb]);
  },
}));
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');
  return { SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
});
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { user: { id: 'poster-1' } }, isLoading: false }),
}));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ refundEscrow: jest.fn() }) }));
jest.mock('../../lib/utils/bounty-visibility', () => ({ markBountyRemovedLocally: jest.fn() }));
jest.mock('../../lib/services/bounty-cancel-refund', () => ({
  ...jest.requireActual('../../lib/services/bounty-cancel-refund'),
  planCancelRefund: (...a: unknown[]) => mockPlan(...a),
  cancelAndRefundBounty: (...a: unknown[]) => mockCancel(...a),
}));
jest.mock('../../lib/services/bounty-funding-service', () => ({
  getBountyFundingRequirement: (...a: unknown[]) => mockFundingRequirement(...a),
}));
jest.mock('../../lib/services/ratings', () => ({
  ratingsService: { hasRated: (...a: unknown[]) => mockHasRated(...a) },
}));
// The money-moving call. Nothing on this page may reach it directly.
jest.mock('../../lib/services/completion-approval', () => ({
  approveAndRelease: (...a: unknown[]) => mockApproveAndRelease(...a),
}));
jest.mock('../../hooks/useBountyLifecycle', () => ({
  useBountyLifecycle: () => ({
    bounty: mockBounty,
    role: 'poster',
    state: resolveBountyLifecycle({ bounty: mockBounty, role: 'poster', ...mockLifecycleArgs } as any),
    otherParty: mockOtherParty,
    applicationCount: mockApplicationCount,
    submission: mockSubmission,
    isLoading: false,
    error: null,
    notFound: false,
    refresh: mockRefresh,
    liveChanges: mockLiveChanges,
  }),
}));
jest.mock('../../lib/services/message-service', () => ({ messageService: { getOrCreateConversation: jest.fn() } }));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn().mockResolvedValue([]) },
}));
jest.mock('../../components/edit-posting-modal', () => ({ EditPostingModal: () => null }));
const mockRewardStatus = jest.fn();
const mockSetReward = jest.fn();
jest.mock('../../lib/services/bounty-reward-service', () => ({
  bountyRewardService: {
    getStatus: (...a: unknown[]) => mockRewardStatus(...a),
    setReward: (...a: unknown[]) => mockSetReward(...a),
  },
}));
// Stands in for the real modal (covered in poster-review-modal-start-on-rating
// .test.tsx); here only whether it opens, and how, matters.
jest.mock('../../components/poster-review-modal', () => {
  const { Text, TouchableOpacity } = require('react-native');
  return {
    PosterReviewModal: (p: any) =>
      p.visible ? (
        <>
          <Text testID="poster-review-modal">{`review:${p.bountyId}:${p.hunterId}:${p.startOnRating ? 'rating' : 'review'}`}</Text>
          <TouchableOpacity testID="poster-review-modal-close" onPress={p.onClose} />
        </>
      ) : null,
  };
});

// ── Focus-first workspace dependencies (app/postings/[bountyId]) ──────────
// The workspace mounts the job thread's pay gate and accept/reject hooks for
// stage D, and reads the pair's conversation and the problem records. None
// of that is under test here, so they are inert.
jest.mock('../../components/accept-funding-gate', () => ({ AcceptFundingGate: () => null }));
jest.mock('../../hooks/useAcceptFunding', () => ({
  useAcceptFunding: () => ({ gate: { active: false }, ensureFunded: jest.fn(), handleAcceptFailure: jest.fn() }),
}));
jest.mock('../../hooks/useAcceptRequest', () => ({ useAcceptRequest: () => ({ handleAcceptRequest: jest.fn() }) }));
jest.mock('../../hooks/useRejectRequest', () => ({ useRejectRequest: () => ({ handleRejectRequest: jest.fn() }) }));
jest.mock('../../hooks/useRequestExpiryPolicy', () => ({
  useRequestExpiryPolicy: () => ({ expiryHours: 72, interactedExpiryHours: 168 }),
}));
// No payment left confirming (E.3); the page waits for this answer (E2E-01).
jest.mock('../../hooks/useUnresolvedDeposit', () => ({
  useUnresolvedDeposit: () => ({ record: null, check: jest.fn(), checked: mockDepositChecked }),
}));
// The hire banner reads device storage; nothing stored here (E2E-05).
jest.mock('../../hooks/useHireBanner', () => ({
  useHireBanner: () => ({ name: mockHireBannerName, ready: true, show: jest.fn(), dismiss: mockDismissBanner }),
}));
jest.mock('../../hooks/useJobStory', () => ({
  useJobStory: (_id: unknown, enabled = true) =>
    enabled ? { rows: mockStoryRows, status: mockStoryStatus, reload: jest.fn() } : { rows: [], status: 'idle', reload: jest.fn() },
}));
jest.mock('../../hooks/useJobWorkspaceData', () => ({
  useJobConversation: () => ({
    conversationId: null,
    lastFromOther: null,
    awaitingReplySince: null,
    messages: [],
    messagesKnown: true,
    loaded: mockConversationLoaded,
    reload: jest.fn(),
  }),
  usePendingApplicants: () => ({ applicants: mockApplicants, loaded: true, ready: mockApplicantsReady, reload: mockReloadApplicants }),
  useHireTime: () => ({ at: mockHireAt, loaded: mockHireLoaded }),
  useClosedOffers: () => ({ names: [], ready: true }),
  useJobProblemRecords: () => ({ cancellation: null, dispute: null }),
}));
jest.mock('../../lib/services/focus-analytics', () => ({ trackWorkspacePrimaryTapped: jest.fn(), trackJobWorkspaceViewed: jest.fn() }));
jest.mock('../../lib/my-jobs/side-labels-store', () => ({ useWorksBothSides: () => false }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));

import BountyDashboard from '../../app/postings/[bountyId]/index';

const OPEN_AT_ACCEPT = {
  id: 'b1',
  title: 'Remove old furniture from my garage',
  description: 'Three chairs and a sofa.',
  amount: 60,
  is_for_honor: false,
  status: 'open',
  funding_mode: 'at_accept',
  accepted_by: null,
  poster_id: 'poster-1',
  created_at: new Date().toISOString(),
};

function lastAlert(): { title: string; message: string; buttons: any[] } {
  // The designed confirmation (J.4) when it's showing, read like an alert.
  const dialog = screen.queryByTestId('confirm-dialog');
  if (dialog) {
    const text = (id: string) => {
      const node = screen.queryByTestId(id);
      if (!node) return '';
      const out: string[] = [];
      const walk = (n: any) => (typeof n === 'string' ? out.push(n) : (n?.children ?? []).forEach(walk));
      walk(node);
      return out.join(' ');
    };
    const yes = screen.getByTestId('confirm-dialog-yes');
    const no = screen.getByTestId('confirm-dialog-no');
    const all = text('confirm-dialog');
    return {
      title: text('confirm-dialog-title') || all,
      message: all,
      buttons: [
        { text: text('confirm-dialog-no').trim(), style: 'cancel', onPress: () => fireEvent.press(no) },
        { text: text('confirm-dialog-yes').trim(), style: 'destructive', onPress: () => fireEvent.press(yes) },
      ] as any[],
    };
  }
  const calls = (Alert.alert as jest.Mock).mock.calls;
  const [title, message, buttons] = calls[calls.length - 1];
  return { title, message, buttons: buttons ?? [] };
}

function pressSecondary(label: string) {
  if (screen.queryByLabelText('More actions')) fireEvent.press(screen.getByLabelText('More actions'));
  fireEvent.press(screen.getByLabelText(label));
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockParams = { bountyId: 'b1' };
  mockBounty = { ...OPEN_AT_ACCEPT };
  mockLifecycleArgs = {};
  mockSubmission = null;
  mockOtherParty = { id: null, name: null, avatar: null };
  mockApplicationCount = 0;
  mockApplicantsReady = true;
  mockApplicants = [];
  mockLiveChanges = 0;
  mockDepositChecked = true;
  mockHireBannerName = null;
  mockHireLoaded = true;
  mockHireAt = null;
  mockConversationLoaded = true;
  mockStoryStatus = 'ready';
  mockStoryRows = [];
  // A real server reply for this at_accept job: nothing funded.
  mockFundingRequirement.mockResolvedValue({ bountyId: 'b1', fundingMode: 'at_accept', alreadyFunded: false });
  mockPlan.mockResolvedValue({ refundAmount: 0, destination: null });
  mockCancel.mockResolvedValue({ refundAmount: 0, destination: null });
  mockHasRated.mockResolvedValue(false);
});

afterEach(() => {
  (Alert.alert as jest.Mock).mockRestore?.();
});


/**
 * Edit and take-down sit under the workspace's collapsed "Other options"
 * (Focus-first handoff). Opens it when it is there; a no-op when the job
 * offers neither, so "not offered" assertions still see nothing.
 */
function openOtherOptions() {
  const toggle = screen.queryByTestId('bounty-manage-actions-toggle');
  if (toggle) fireEvent.press(toggle);
}

describe('Fix 1: Contact support', () => {
  it('opens the real support form with the job id, not the job composer', () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockLifecycleArgs = { hasDispute: true };
    render(<BountyDashboard />);
    openOtherOptions();
    fireEvent.press(screen.getByLabelText('Help with this job'));
    fireEvent.press(screen.getByLabelText('Talk to a person at Bounty'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    const [target] = mockPush.mock.calls[0];
    expect(target).toEqual({
      pathname: '/support/contact',
      params: { entry: 'job_poster', bountyId: 'b1', bountyTitle: 'Remove old furniture from my garage' },
    });
    expect(JSON.stringify(mockPush.mock.calls)).not.toContain('need-help-screen');
  });
});

describe("#1166: the job's time in the poster's own job details", () => {
  const openDetails = () => {
    render(<BountyDashboard />);
    fireEvent.press(screen.getByTestId('job-details-toggle'));
  };

  it('shows the schedule the composer stored, not only the old free text', () => {
    mockBounty = { ...OPEN_AT_ACCEPT, schedule_type: 'flexible', timeline: '' };
    openDetails();
    expect(screen.getByText('Flexible schedule')).toBeTruthy();
  });

  it('still shows the free text on a job from before the schedule existed', () => {
    mockBounty = { ...OPEN_AT_ACCEPT, timeline: 'Saturday morning' };
    openDetails();
    expect(screen.getByText('Saturday morning')).toBeTruthy();
  });
});

describe('#1152: the offers on screen follow a live change', () => {
  // The count stays the same when a helper renames themselves, or when one
  // offer is withdrawn as another arrives.
  const change = () => {
    mockReloadApplicants.mockClear(); // opening the page re-reads them too
    mockLiveChanges += 1;
    screen.rerender(<BountyDashboard />);
  };

  it('re-reads them even when their number is the same', () => {
    mockApplicationCount = 2;
    render(<BountyDashboard />);
    change();
    expect(mockReloadApplicants).toHaveBeenCalledTimes(1);
    screen.rerender(<BountyDashboard />);
    expect(mockReloadApplicants).toHaveBeenCalledTimes(1);
  });

  it('does not once someone is hired, or with no offers', () => {
    render(<BountyDashboard />);
    change();
    expect(mockReloadApplicants).not.toHaveBeenCalled();
    mockApplicationCount = 2;
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    change();
    expect(mockReloadApplicants).not.toHaveBeenCalled();
  });
});

describe('#1244: a changed reward', () => {
  const rewardRow = () => within(screen.getByTestId('reward-row'));
  /** Opens the sheet, raises by $5 and saves. */
  const raise = async () => {
    fireEvent.press(screen.getByTestId('reward-row-change'));
    await waitFor(() => expect(screen.getByTestId('reward-input').props.value).toBe('60'));
    fireEvent.press(screen.getByTestId('reward-plus'));
    await act(async () => fireEvent.press(screen.getByTestId('reward-save')));
  };

  beforeEach(() => {
    mockBounty = { ...OPEN_AT_ACCEPT, updated_at: '2026-12-16T10:00:00Z' };
    mockRewardStatus.mockResolvedValue({
      amount: 60, minimumAmount: 5, maximumAmount: 10000, pendingOffers: 0, lockedReason: null, canRaise: true, canLower: true,
    });
    mockSetReward.mockResolvedValue({ amount: 65, previousAmount: 60, changed: true });
    // The page's own read is still out: what it shows meanwhile is the point.
    mockRefresh.mockReturnValue(new Promise(() => {}));
  });

  it('is on the page the moment the page says so', async () => {
    render(<BountyDashboard />);
    expect(rewardRow().getByText('$60')).toBeTruthy();
    await raise();
    expect(screen.getByText(/^Reward changed to \$65\./)).toBeTruthy();
    expect(rewardRow().getByText('$65')).toBeTruthy();
    expect(screen.queryByText('$60')).toBeNull();
  });

  it("gives way to the page's own read, whatever that says", async () => {
    const view = render(<BountyDashboard />);
    await raise();
    // Changed again from another phone before this page re-read.
    mockBounty = { ...mockBounty, amount: 70, updated_at: '2026-12-16T10:05:00Z' };
    view.rerender(<BountyDashboard />);
    expect(rewardRow().getByText('$70')).toBeTruthy();
  });
});

describe('#1241: a receipt for a finished job', () => {
  const mockShare = jest.fn();
  const paid = (amount: number) => [
    { kind: 'paid_in', at: '2026-12-12T18:00:00Z', actor: 'you', amount, revision: null, isEstimate: false },
    { kind: 'paid', at: '2026-12-14T18:00:00Z', actor: null, amount: null, revision: null, isEstimate: false },
  ];

  beforeEach(() => {
    // The shared react-native mock has no Share.
    jest.requireMock('react-native').Share = { share: mockShare };
    mockShare.mockReset().mockResolvedValue({ action: 'sharedAction' });
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'completed', accepted_by: 'hunter-1', completed_at: '2026-12-14T18:00:00Z' };
    mockOtherParty = { id: 'hunter-1', name: 'Ana R.', avatar: null };
    mockHasRated.mockResolvedValue(true);
  });

  it('says what was paid and shares it', async () => {
    mockStoryRows = paid(60);
    render(<BountyDashboard />);
    await waitFor(() => expect(screen.getByText('You paid $60 on December 12')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByTestId('job-receipt-share')));
    expect(mockShare).toHaveBeenCalledWith({
      title: 'Receipt: Remove old furniture from my garage',
      message: expect.stringContaining('Released to Ana: December 14, 2026'),
    });
  });

  it('the finished page does not wait for it', async () => {
    mockStoryStatus = 'loading';
    render(<BountyDashboard />);
    await waitFor(() => expect(screen.getByText('Done. Released to Ana.')).toBeTruthy());
    expect(screen.queryByTestId('job-receipt')).toBeNull();
  });

  it('a for-honor job has none, and does not ask for one', async () => {
    mockBounty = { ...mockBounty, is_for_honor: true, amount: 0 };
    mockStoryRows = paid(60);
    render(<BountyDashboard />);
    await waitFor(() => expect(screen.getByText('Done. Ana finished the job.')).toBeTruthy());
    expect(screen.queryByTestId('job-receipt')).toBeNull();
  });

  it('is not offered when the record and the job disagree, or the record could not be read', async () => {
    mockStoryRows = paid(45);
    const view = render(<BountyDashboard />);
    await waitFor(() => expect(screen.getByText('Done. Released to Ana.')).toBeTruthy());
    expect(screen.queryByTestId('job-receipt')).toBeNull();
    mockStoryRows = [];
    mockStoryStatus = 'failed';
    view.rerender(<BountyDashboard />);
    expect(screen.queryByTestId('job-receipt')).toBeNull();
  });
});

describe('straight from posting', () => {
  const { trackJobWorkspaceViewed } = require('../../lib/services/focus-analytics');

  it('says what happens next (not "live" a third time, #1135), and Go to My Jobs goes back to the tab already underneath', () => {
    mockParams = { bountyId: 'b1', posted: '1' };
    mockReplace.mockClear();
    mockBack.mockClear();
    (trackJobWorkspaceViewed as jest.Mock).mockClear();
    const view = render(<BountyDashboard />);
    expect(screen.getByText('Hunters can see it now.')).toBeTruthy();
    expect(screen.queryByText('Your bounty is live.')).toBeNull();
    expect(screen.queryByText('Your job is posted.')).toBeNull();
    view.rerender(<BountyDashboard />);
    expect((trackJobWorkspaceViewed as jest.Mock).mock.calls).toEqual([
      [{ bountyId: 'b1', side: 'posted', screenId: 'A', justPosted: true }],
    ]);
    fireEvent.press(screen.getByLabelText('Go to My Jobs'));
    expect(mockBack).toHaveBeenCalledTimes(1);
    // Not a fresh link to the tab, which didn't say which bounty was just posted.
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe('E2E-01: the stage waits for every read it depends on', () => {
  const ACTIONS = /See each person|See this person|Done|Add a photo or details|Send rating|Review the completed work/;

  function expectOnlyLoader() {
    expect(screen.getByLabelText('Loading your job')).toBeTruthy();
    expect(screen.queryByTestId('poster-workspace')).toBeNull();
    expect(screen.queryByText(ACTIONS)).toBeNull();
  }

  it('three offers counted, list not in yet: the loader, never "No one has applied yet" or an action', () => {
    mockApplicationCount = 3;
    mockLifecycleArgs = { applicationCount: 3 };
    mockApplicantsReady = false;
    const view = render(<BountyDashboard />);
    expectOnlyLoader();
    expect(screen.queryByText(/No one has applied yet|Your bounty is live/)).toBeNull();
    mockApplicantsReady = true;
    view.rerender(<BountyDashboard />);
    expect(screen.getByText('3 people want to help.')).toBeTruthy();
  });

  it('whether a payment is still confirming is not known yet: the loader', () => {
    mockApplicationCount = 3;
    mockLifecycleArgs = { applicationCount: 3 };
    mockDepositChecked = false;
    const view = render(<BountyDashboard />);
    expectOnlyLoader();
    mockDepositChecked = true;
    view.rerender(<BountyDashboard />);
    expect(screen.getByText('3 people want to help.')).toBeTruthy();
  });

  it('a finished job waits for "already rated?" before offering a rating', async () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'completed', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null };
    let answer!: (v: boolean) => void;
    mockHasRated.mockReturnValue(new Promise<boolean>((r) => (answer = r)));
    render(<BountyDashboard />);
    expectOnlyLoader();
    await act(async () => answer(true));
    expect(screen.getByText('Done. Released to ana_hunts.')).toBeTruthy();
    expect(screen.queryByLabelText('Send rating')).toBeNull();
  });

  it('once shown, a refetch never drops back to the loader', () => {
    mockApplicationCount = 3;
    mockLifecycleArgs = { applicationCount: 3 };
    const view = render(<BountyDashboard />);
    expect(screen.getByText('3 people want to help.')).toBeTruthy();
    // A reload of the offer list in flight.
    mockApplicantsReady = false;
    view.rerender(<BountyDashboard />);
    expect(screen.getByText('3 people want to help.')).toBeTruthy();
    expect(screen.queryByLabelText('Loading your job')).toBeNull();
  });
});

describe('E2E-05: the hire moment and the hired stage', () => {
  const hired = () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'Ana', avatar: null };
  };

  it('the hire banner stays on the page until the poster dismisses it', () => {
    hired();
    mockHireBannerName = 'Ana';
    render(<BountyDashboard />);
    const banner = within(screen.getByTestId('hire-banner'));
    expect(banner.getByText('You chose Ana.')).toBeTruthy();
    expect(banner.getByText('Ana is your helper now.')).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Dismiss: you chose Ana'));
    expect(mockDismissBanner).toHaveBeenCalled();
  });

  it('the banner goes once the work is in: it is no longer news (golden-path audit 2026-12-11)', () => {
    hired();
    mockHireBannerName = 'Ana';
    mockLifecycleArgs = { submissionStatus: 'pending' };
    mockSubmission = { id: 's1', status: 'pending', proof_items: [], submitted_at: new Date().toISOString(), hunter_id: 'hunter-1' };
    render(<BountyDashboard />);
    expect(screen.getByLabelText('Review the completed work')).toBeTruthy();
    expect(screen.queryByTestId('hire-banner')).toBeNull();
  });

  it('no banner when nothing is stored for this job', () => {
    hired();
    render(<BountyDashboard />);
    expect(screen.queryByTestId('hire-banner')).toBeNull();
    // The hired stage, not "working": agree a day and time.
    expect(screen.getByText('Ana is your helper.')).toBeTruthy();
    expect(screen.getByText(/Agree a day and time with Ana\./)).toBeTruthy();
    expect(screen.queryByText(/working on your job/)).toBeNull();
    // The lock note too: "your helper", never "working on this" before they are.
    expect(screen.queryByText(/working on this/)).toBeNull();
    expect(screen.getByText(/^Ana is your helper on this job, so its price, place and time can't change/)).toBeTruthy();
  });

  it('waits for the hire time before showing hired / working / silent', () => {
    hired();
    mockHireLoaded = false;
    const view = render(<BountyDashboard />);
    expect(screen.getByLabelText('Loading your job')).toBeTruthy();
    expect(screen.queryByText(/your helper|working on your job/)).toBeNull();
    mockHireLoaded = true;
    view.rerender(<BountyDashboard />);
    expect(screen.getByText('Ana is your helper.')).toBeTruthy();
  });

  it('silent: "Tell us Ana hasn\'t replied" opens the report screen for this job with the reason chosen', () => {
    hired();
    // Hired four days ago, not a word since (no messages at all).
    mockHireAt = new Date(Date.now() - 4 * 24 * 3_600_000).toISOString();
    render(<BountyDashboard />);
    expect(screen.getByText(/^You haven't heard from Ana since /)).toBeTruthy();
    fireEvent.press(screen.getByLabelText("Tell us Ana hasn't replied"));
    expect(mockPush).toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/bounty/[id]/dispute', params: { id: 'b1', reason: 'hunter_unresponsive' } })
    );
  });

  it('right after choosing someone (page already showing, hire time not in yet) it never says "working"', () => {
    // The offers stage is on screen first...
    mockApplicationCount = 1;
    mockLifecycleArgs = { applicationCount: 1 };
    const view = render(<BountyDashboard />);
    expect(screen.getByText('1 person wants to help.')).toBeTruthy();
    // ...then the hire lands: the job reads in progress, the hire time and
    // messages are still loading.
    hired();
    mockApplicationCount = 0;
    mockLifecycleArgs = {};
    mockHireLoaded = false;
    mockConversationLoaded = false;
    view.rerender(<BountyDashboard />);
    expect(screen.queryByText(/working on your job/)).toBeNull();
    expect(screen.getByText('Ana is your helper.')).toBeTruthy();
  });

  it("waits for the pair's messages too", () => {
    hired();
    mockConversationLoaded = false;
    render(<BountyDashboard />);
    expect(screen.getByLabelText('Loading your job')).toBeTruthy();
  });
});

describe('Fix 2: Payment card', () => {
  it('an unhired pay-when-you-choose job says nothing has been paid, never "escrow"', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/You haven't paid anything yet\./)).toBeTruthy();
    expect(screen.getByText(/You only pay when you choose someone\./)).toBeTruthy();
    expect(screen.queryByText(/is with Bounty\. Nobody is paid until you approve/i)).toBeNull();
    expect(mockPlan).toHaveBeenCalledWith(expect.objectContaining({ id: 'b1' }));
  });

  it('says it is checking, not "held", while the server read is in flight', () => {
    mockPlan.mockReturnValue(new Promise(() => {}));
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.getByText(/Checking your payment…/)).toBeTruthy();
    expect(screen.queryByText(/escrow/i)).toBeNull();
  });

  it('a failed read claims neither way', async () => {
    mockPlan.mockRejectedValue(new Error('offline'));
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/couldn't check your payment/i)).toBeTruthy();
    expect(screen.queryByText(/is with Bounty\. Nobody is paid until you approve/i)).toBeNull();
    expect(screen.queryByText(/You haven't paid anything yet\./)).toBeNull();
  });

  it('a job that really was paid for keeps the truthful escrow line, naming no recipient', async () => {
    mockBounty = { ...OPEN_AT_ACCEPT, funding_mode: 'at_post' };
    mockPlan.mockResolvedValue({ refundAmount: 60, destination: 'wallet' });
    // Even if the "other party" resolved to the poster themself, they are not named.
    mockOtherParty = { id: 'poster-1', name: 'poster_username', avatar: null };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/Your \$60 is with Bounty\. Nobody is paid until you approve\./)).toBeTruthy();
    const { within } = require('@testing-library/react-native');
    expect(within(screen.getByTestId('bounty-payment-state')).queryByText(/poster_username/)).toBeNull();
  });

  it('a hired job keeps the held line, with no time to agree', () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null };
    render(<BountyDashboard />);
    openOtherOptions();
    // E2E-05: hired with no word yet is "your helper", not "working on your job".
    expect(screen.getByText('ana_hunts is your helper.')).toBeTruthy();
    expect(screen.getByText(/Your \$60 is with Bounty\. Nobody is paid until you approve\./)).toBeTruthy();
    // Past the open stage the server read isn't needed.
    expect(mockPlan).not.toHaveBeenCalled();
  });

  it.each([
    [true, "Stripe checked ana_hunts's photo ID for Bounty"],
    [false, "ana_hunts hasn't verified a photo ID yet"],
  ])('hired: the helper ID line (verified=%s), with its link', (idVerified, line) => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null, idVerified } as any;
    render(<BountyDashboard />);
    expect(screen.getByTestId('helper-id-line-text')).toHaveTextContent(line);
    expect(screen.getByTestId('helper-id-line-link')).toHaveTextContent('What Bounty checks');
  });

  it("hired, but the helper's ID status couldn't be read: no claim either way", () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null, idVerified: null } as any;
    render(<BountyDashboard />);
    expect(screen.queryByTestId('helper-id-line')).toBeNull();
  });

  it('a completed job says the money went to the hunter', async () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'completed', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null };
    render(<BountyDashboard />);
    // The finished stage waits for the "already rated?" answer (E2E-01).
    expect(await screen.findByText('Done. Released to ana_hunts.')).toBeTruthy();
  });
});

describe('Fix 3: completion review', () => {
  it('opens PosterReviewModal (its own confirmation) and releases nothing on the tap', () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockLifecycleArgs = { submissionStatus: 'pending' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.queryByTestId('poster-review-modal')).toBeNull();
    // The workspace shows the resolver's review action as the handoff's \"Review the completed work\".
    fireEvent.press(screen.getByLabelText('Review the completed work'));
    expect(screen.getByTestId('poster-review-modal').props.children).toBe('review:b1:hunter-1:review');
    expect(mockPush).not.toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/postings/[bountyId]/review-and-verify' })
    );
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });
});

describe('E2E-17: how long the poster has to check the work', () => {
  const submittedAt = new Date(Date.now() - 2 * 3600e3).toISOString();
  function renderReview() {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockLifecycleArgs = { submissionStatus: 'pending' };
    mockSubmission = { id: 's1', status: 'pending', proof_items: [], submitted_at: submittedAt, hunter_id: 'hunter-1' };
    render(<BountyDashboard />);
  }

  afterEach(() => {
    FOCUS_POLICY.reviewWindow = null;
  });

  it('shows nothing while FOCUS_POLICY.reviewWindow is unset', () => {
    renderReview();
    expect(screen.getByLabelText('Review the completed work')).toBeTruthy();
    expect(screen.queryByTestId('review-deadline')).toBeNull();
  });

  it('shows the deadline and what happens after it once the window is set', () => {
    FOCUS_POLICY.reviewWindow = 72;
    renderReview();
    expect(within(screen.getByTestId('review-deadline')).getByText(
      /^You have until .+ to check .+ work\. If you don't answer by then, a person at Bounty will look at it\.$/
    )).toBeTruthy();
  });
});

describe('Fix 6: Leave a review', () => {
  const completed = () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'completed', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null };
  };

  it('opens the rating step, not the payout receipt', async () => {
    completed();
    render(<BountyDashboard />);
    await screen.findByLabelText('Send rating');
    openOtherOptions();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Send rating'));
    });
    expect(mockHasRated).toHaveBeenCalledWith('poster-1', 'b1', 'hunter-1');
    expect(screen.getByTestId('poster-review-modal').props.children).toBe('review:b1:hunter-1:rating');
    expect(mockPush).not.toHaveBeenCalledWith(expect.objectContaining({ pathname: '/postings/[bountyId]/payout' }));
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });

  it('does not ask again once this hunter was rated for this job', async () => {
    completed();
    mockHasRated.mockResolvedValue(true);
    render(<BountyDashboard />);
    // E2E-01: the stage waits for the answer, so "Send rating" never shows
    // (not even for a moment) to a poster who already rated.
    expect((await screen.findAllByLabelText('Back to My Jobs')).length).toBeGreaterThan(0);
    expect(screen.queryByLabelText('Send rating')).toBeNull();
    expect(screen.queryByTestId('poster-review-modal')).toBeNull();
  });

  it('a failed check opens nothing and says to try again', async () => {
    completed();
    mockHasRated.mockRejectedValue(new Error('offline'));
    render(<BountyDashboard />);
    // A failed check is still an answer: the rating is offered.
    await screen.findByLabelText('Send rating');
    openOtherOptions();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Send rating'));
    });
    expect(screen.queryByTestId('poster-review-modal')).toBeNull();
    expect(lastAlert().title).toBe("Couldn't open the review");
  });

  it('?openReview=true (rating_reminder) opens the rating step on its own', async () => {
    completed();
    mockParams = { bountyId: 'b1', openReview: 'true' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByTestId('poster-review-modal')).toBeTruthy();
    expect(screen.getByTestId('poster-review-modal').props.children).toBe('review:b1:hunter-1:rating');
  });

  it('?openReview=true does nothing on a job that is not finished', async () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockParams = { bountyId: 'b1', openReview: 'true' };
    render(<BountyDashboard />);
    openOtherOptions();
    await act(async () => {});
    expect(screen.queryByTestId('poster-review-modal')).toBeNull();
    expect(mockHasRated).not.toHaveBeenCalled();
  });
});

describe('Fix 8: take-down wording', () => {
  it('an unfunded job says "Take this job down" and never "Cancel and refund"', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/You haven't paid anything yet\./);
    expect(screen.getByLabelText('Take this job down')).toBeTruthy();
    expect(screen.queryByText('Cancel and refund')).toBeNull();
    expect(screen.queryByLabelText('Cancel and refund')).toBeNull();

    await act(async () => {
      fireEvent.press(screen.getByLabelText('Take this job down'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    const confirm = lastAlert();
    // Fix D: the confirmation matches the button.
    expect(confirm.title).toBe('Take down \u201cRemove old furniture from my garage\u201d?');
    expect(confirm.message).toContain("You haven't been charged, so there's nothing to refund.");
    const go = confirm.buttons.find((b: any) => b.style === 'destructive');
    expect(go.text).toBe('Yes, take it down');
    expect(mockCancel).not.toHaveBeenCalled();
    await act(async () => {
      go.onPress();
    });
    await waitFor(() => expect(mockCancel).toHaveBeenCalledTimes(1));
    expect(mockCancel.mock.calls[0][2]).toEqual({ refundAmount: 0, destination: null });
    await waitFor(() => expect(lastAlert().title).toBe('Job taken down'));
  });

  it('the confirmation re-reads on tap and acts on the fresh answer, not the one on screen', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/You haven't paid anything yet\./);
    // Paid for in the meantime (e.g. on another device).
    mockPlan.mockResolvedValue({ refundAmount: 60, destination: 'wallet' });
    mockFundingRequirement.mockResolvedValue({ bountyId: 'b1', fundingMode: 'at_accept', alreadyFunded: true });
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Take this job down'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    expect(lastAlert().title).toBe('Cancel and refund?');
    await act(async () => {
      lastAlert().buttons.find((b: any) => b.style === 'destructive').onPress();
    });
    await waitFor(() => expect(mockCancel).toHaveBeenCalledTimes(1));
    expect(mockCancel.mock.calls[0][2]).toEqual({ refundAmount: 60, destination: 'wallet' });
  });

  it('a funded job keeps "Cancel and refund" and the same cancel service', async () => {
    mockPlan.mockResolvedValue({ refundAmount: 60, destination: 'wallet' });
    mockFundingRequirement.mockResolvedValue({ bountyId: 'b1', fundingMode: 'at_accept', alreadyFunded: true });
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByLabelText('Cancel and refund')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Cancel and refund'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    expect(lastAlert().message).toContain('$60 goes back to your Bounty balance.');
    await act(async () => {
      lastAlert().buttons.find((b: any) => b.style === 'destructive').onPress();
    });
    await waitFor(() => expect(mockCancel).toHaveBeenCalledTimes(1));
    expect(mockCancel.mock.calls[0][2]).toEqual({ refundAmount: 60, destination: 'wallet' });
  });

  it('a for-honor job has no money to refund either', () => {
    mockBounty = { ...OPEN_AT_ACCEPT, is_for_honor: true, amount: 0 };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.getByLabelText('Take this job down')).toBeTruthy();
    expect(mockPlan).not.toHaveBeenCalled();
  });
});

describe('A: a failed funding read is never shown as payment', () => {
  // planCancelRefund leans toward refunding when the funding read fails, so it
  // reports a refund; the re-read gets the client fallback, which says at_post.
  beforeEach(() => {
    mockPlan.mockResolvedValue({ refundAmount: 60, destination: 'wallet' });
    mockFundingRequirement.mockResolvedValue({ bountyId: 'b1', fundingMode: 'at_post', alreadyFunded: true });
  });

  it('the Payment card and button say neither "held" nor "refund"', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/couldn't check your payment/i)).toBeTruthy();
    expect(screen.queryByText(/is with Bounty\. Nobody is paid until you approve/i)).toBeNull();
    expect(screen.getByLabelText('Take this job down')).toBeTruthy();
    expect(screen.queryByLabelText('Cancel and refund')).toBeNull();
    expect(mockFundingRequirement).toHaveBeenCalledWith('b1');
  });

  it('the confirmation hedges, but the take-down acts on the same plan as before', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/couldn't check your payment/i);
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Take this job down'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    const confirm = lastAlert();
    expect(confirm.title).toBe('Take down \u201cRemove old furniture from my garage\u201d?');
    expect(confirm.message).toContain("We couldn't confirm whether you've been charged for it.");
    expect(confirm.message).toContain('If you were, $60 goes back to your Bounty balance.');
    await act(async () => {
      confirm.buttons.find((b: any) => b.style === 'destructive').onPress();
    });
    await waitFor(() => expect(mockCancel).toHaveBeenCalledTimes(1));
    // Behavior unchanged: the refund is still attempted, exactly as planned.
    expect(mockCancel.mock.calls[0][2]).toEqual({ refundAmount: 60, destination: 'wallet' });
  });

  it('a confirmed charge on an at_accept job is shown as held, with refund wording', async () => {
    mockFundingRequirement.mockResolvedValue({ bountyId: 'b1', fundingMode: 'at_accept', alreadyFunded: true });
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/Your \$60 is with Bounty\. Nobody is paid until you approve\./)).toBeTruthy();
    expect(screen.getByLabelText('Cancel and refund')).toBeTruthy();
  });

  it('an at_post job is not re-read (its fallback and real answers agree)', async () => {
    mockBounty = { ...OPEN_AT_ACCEPT, funding_mode: 'at_post' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/Your \$60 is with Bounty\. Nobody is paid until you approve\./)).toBeTruthy();
    expect(mockFundingRequirement).not.toHaveBeenCalled();
  });
});

describe('C: Applications card', () => {
  beforeEach(() => {
    mockApplicationCount = 3;
  });

  it('unpaid: says you are charged only when you accept', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/You only pay when you choose someone\./)).toBeTruthy();
    expect(screen.getByText('3 people want to help.')).toBeTruthy();
  });

  it('paid up front: says so, and never "charged only when you accept"', async () => {
    mockBounty = { ...OPEN_AT_ACCEPT, funding_mode: 'at_post' };
    mockPlan.mockResolvedValue({ refundAmount: 60, destination: 'wallet' });
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/Your \$60 is with Bounty\. Nobody is paid until you approve\./)).toBeTruthy();
    expect(screen.queryByText(/You only pay when you choose/)).toBeNull();
  });

  it('checking or unknown: makes no payment claim', async () => {
    mockPlan.mockReturnValue(new Promise(() => {}));
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.getByText('3 people want to help.')).toBeTruthy();
    expect(screen.getByText(/Checking your payment…/)).toBeTruthy();
    expect(screen.queryByText(/You only pay when you choose/)).toBeNull();
    expect(screen.queryByText(/is with Bounty/)).toBeNull();
  });
});

describe('QA pass 2: resilience (2026-11-15)', () => {
  it('coming back to the page re-reads it; the first focus does not double the initial load', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/You haven't paid anything yet\./);
    expect(mockRefresh).not.toHaveBeenCalled();
    // e.g. back from Requests after accepting an offer.
    await act(async () => {
      mockFocusCallback?.();
    });
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('a failed payment read offers "Check again", which re-reads and shows the real answer', async () => {
    mockPlan.mockRejectedValueOnce(new Error('offline'));
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByText(/couldn't check your payment/i)).toBeTruthy();
    const retry = screen.getByLabelText('Check payment again');
    expect(retry.props.accessibilityRole ?? 'button').toBe('button');
    await act(async () => {
      fireEvent.press(retry);
    });
    expect(await screen.findByText(/You haven't paid anything yet\./)).toBeTruthy();
    expect(screen.queryByLabelText('Check payment again')).toBeNull();
    expect(mockPlan).toHaveBeenCalledTimes(2);
  });

  it('"Check again" only appears when the read failed', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/You haven't paid anything yet\./);
    expect(screen.queryByLabelText('Check payment again')).toBeNull();
  });

  it('a double tap on "Take this job down" reads once and shows one confirmation', async () => {
    let resolvePlan: (v: unknown) => void = () => {};
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/You haven't paid anything yet\./);
    mockPlan.mockClear();
    mockPlan.mockReturnValue(new Promise(r => { resolvePlan = r; }));
    const button = screen.getByLabelText('Take this job down');
    fireEvent.press(button);
    fireEvent.press(button);
    await act(async () => {
      resolvePlan({ refundAmount: 0, destination: null });
    });
    expect(mockPlan).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.getAllByTestId('confirm-dialog')).toHaveLength(1));
    expect(lastAlert().title).toBe('Take down \u201cRemove old furniture from my garage\u201d?');
    expect(mockCancel).not.toHaveBeenCalled();
  });

  it('a failed take-down check says nothing changed and does not cancel', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/You haven't paid anything yet\./);
    mockPlan.mockRejectedValue(new Error('offline'));
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Take this job down'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    expect(lastAlert().title).toBe("Can't take this job down right now");
    expect(lastAlert().message).toContain('nothing was changed');
    expect(mockCancel).not.toHaveBeenCalled();
  });

  it('closing the review sheet any way re-reads the page, so it never shows a stale "Review & release"', async () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1' };
    mockLifecycleArgs = { submissionStatus: 'pending' };
    render(<BountyDashboard />);
    openOtherOptions();
    // The workspace shows the resolver's review action as the handoff's \"Review the completed work\".
    fireEvent.press(screen.getByLabelText('Review the completed work'));
    expect(screen.getByTestId('poster-review-modal')).toBeTruthy();
    await act(async () => {
      fireEvent.press(screen.getByTestId('poster-review-modal-close'));
    });
    expect(screen.queryByTestId('poster-review-modal')).toBeNull();
    expect(mockRefresh).toHaveBeenCalledTimes(1);
  });

  it('the payment status line is a polite live region (announced when "Checking…" resolves)', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByText(/You haven't paid anything yet\./);
    expect(screen.getByTestId('bounty-payment-state').props.accessibilityLiveRegion).toBe('polite');
  });
});

describe('The story so far, from the event log', () => {
  const DAY = 86_400_000;
  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
  const row = (kind: string, daysAgo: number, extra: Record<string, unknown> = {}) => ({
    kind,
    at: at(daysAgo),
    actor: null,
    amount: null,
    revision: null,
    isEstimate: false,
    ...extra,
  });
  const hired = () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-1', created_at: at(3) };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null };
    mockHireAt = at(1);
  };
  const storyText = () => {
    const out: string[] = [];
    const walk = (n: any) => (typeof n === 'string' ? out.push(n) : (n?.children ?? []).forEach(walk));
    walk(screen.getByTestId('story-so-far'));
    return out.join(' | ');
  };

  it("tells what the server recorded: the helper's offer and the money held", () => {
    hired();
    mockStoryRows = [
      row('posted', 3, { actor: 'you' }),
      row('offer', 2, { actor: 'helper' }),
      row('chosen', 1, { actor: 'you' }),
      row('paid_in', 1, { actor: 'you', amount: 60 }),
    ];
    render(<BountyDashboard />);
    expect(storyText()).toContain('ana_hunts made an offer');
    expect(storyText()).toContain('You chose ana_hunts and paid $60 into Bounty');
  });

  it('says nothing about money the server has no record of (the old rebuild said "paid" from the funding mode)', () => {
    hired();
    mockStoryRows = [row('posted', 3, { actor: 'you' }), row('chosen', 1, { actor: 'you' })];
    render(<BountyDashboard />);
    expect(storyText()).toContain('You chose ana_hunts');
    expect(storyText()).not.toMatch(/paid/);
  });

  it('only if the read failed: the job timestamps, as before', () => {
    hired();
    mockStoryStatus = 'failed';
    render(<BountyDashboard />);
    expect(storyText()).toContain('You posted the job');
    expect(storyText()).toContain('You chose ana_hunts and paid $60 into Bounty');
    expect(storyText()).not.toContain('made an offer');
  });

  it('while the read is out: the loader, never one story and then another', () => {
    hired();
    mockStoryStatus = 'loading';
    const view = render(<BountyDashboard />);
    expect(screen.getByLabelText('Loading your job')).toBeTruthy();
    expect(screen.queryByTestId('story-so-far')).toBeNull();
    mockStoryStatus = 'ready';
    mockStoryRows = [row('posted', 3, { actor: 'you' }), row('offer', 2, { actor: 'helper' })];
    view.rerender(<BountyDashboard />);
    expect(storyText()).toContain('ana_hunts made an offer');
  });
});

/** True when `node` sits inside the page's ScrollView (it scrolls away). */
function insideScroll(node: any): boolean {
  const { ScrollView } = require('react-native');
  const scrolls = screen.UNSAFE_queryAllByType(ScrollView);
  for (let n = node.parent; n; n = n.parent) if (scrolls.includes(n)) return true;
  return false;
}

describe('Pinned controls: back + Help, and the step 2 person view', () => {
  const offer = (id: string, username: string) => ({
    id,
    hunter_id: `hunter-${id}`,
    status: 'pending',
    created_at: '2026-11-20T10:00:00.000Z',
    profile: { username, avatar: null },
  });

  it('the job page keeps "My Jobs" and Help pinned above the scroll', () => {
    render(<BountyDashboard />);
    const back = screen.getByLabelText('Back to My Jobs');
    const help = screen.getByLabelText('Help with this job');
    expect(insideScroll(back)).toBe(false);
    expect(insideScroll(help)).toBe(false);
    // Only one back row: the header doesn't draw a second one.
    expect(screen.getAllByLabelText('Back to My Jobs')).toHaveLength(1);
  });

  it('step 2: "Your job" + Help are pinned, and Ask / Next / Choose sit in the pinned footer', () => {
    mockApplicationCount = 2;
    mockApplicants = [offer('r1', 'ana_hunts'), offer('r2', 'ben_builds')];
    render(<BountyDashboard />);
    fireEvent.press(screen.getByLabelText('See each person'));

    expect(screen.getByTestId('poster-person-view')).toBeTruthy();
    for (const id of ['person-ask', 'person-next', 'person-choose', 'person-pass']) {
      expect(insideScroll(screen.getByTestId(id))).toBe(false);
    }
    expect(insideScroll(screen.getByLabelText('Back to Your job'))).toBe(false);
    expect(screen.getAllByLabelText('Back to Your job')).toHaveLength(1);

    // Next moves to the next person; Back returns to the job page.
    expect(screen.getByText(/^Choose ana/)).toBeTruthy();
    fireEvent.press(screen.getByTestId('person-next'));
    expect(screen.getByText(/^Choose ben/)).toBeTruthy();
    expect(screen.queryByText(/^Choose ana/)).toBeNull();
    fireEvent.press(screen.getByLabelText('Back to Your job'));
    expect(screen.queryByTestId('poster-person-view')).toBeNull();
  });

  // #1171: a withdrawn offer left the list with no word, and the next person
  // took the withdrawn one's place on screen, "Choose" button included.
  it('step 2: the person being read withdraws: back to the job, which says so', () => {
    mockApplicationCount = 2;
    mockApplicants = [offer('r1', 'ana_hunts'), offer('r2', 'ben_builds')];
    const view = render(<BountyDashboard />);
    fireEvent.press(screen.getByLabelText('See each person'));
    expect(screen.getByText(/^Choose ana/)).toBeTruthy();

    mockApplicationCount = 1;
    mockApplicants = [offer('r2', 'ben_builds')];
    view.rerender(<BountyDashboard />);

    expect(screen.queryByTestId('poster-person-view')).toBeNull();
    expect(screen.queryByText(/^Choose ben/)).toBeNull();
    expect(screen.getByText(/^ana.*'s offer is no longer available\.$/)).toBeTruthy();
  });

  it('step 2: someone else withdraws: the person being read stays', () => {
    mockApplicationCount = 2;
    mockApplicants = [offer('r1', 'ana_hunts'), offer('r2', 'ben_builds')];
    const view = render(<BountyDashboard />);
    fireEvent.press(screen.getByLabelText('See each person'));
    fireEvent.press(screen.getByTestId('person-next'));

    mockApplicationCount = 1;
    mockApplicants = [offer('r2', 'ben_builds')];
    view.rerender(<BountyDashboard />);

    expect(screen.getByText(/^Choose ben/)).toBeTruthy();
    fireEvent.press(screen.getByLabelText('Back to Your job'));
    expect(screen.getByText(/^ana.*'s offer is no longer available\.$/)).toBeTruthy();
  });

  it('a hire closes the other offers without a note about each', () => {
    mockApplicationCount = 2;
    mockApplicants = [offer('r1', 'ana_hunts'), offer('r2', 'ben_builds')];
    const view = render(<BountyDashboard />);
    mockApplicationCount = 0;
    mockApplicants = [];
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'in_progress', accepted_by: 'hunter-r1' };
    view.rerender(<BountyDashboard />);
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('step 2: "Next person" is disabled on the last person', () => {
    mockApplicationCount = 1;
    mockApplicants = [offer('r1', 'ana_hunts')];
    render(<BountyDashboard />);
    fireEvent.press(screen.getByLabelText(/See (each|this) person/));
    const next = screen.getByTestId('person-next');
    expect(next.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
  });
});

// PR #1311: the stage button "Back to My Jobs" opens My Jobs (the poster's own
// list, "myPostings"), even when the page was opened from a notification or the
// feed. The quiet buttons still go back to where the person came from.
describe('stage buttons that leave the job page', () => {
  const { bountyAppTabPath } = jest.requireActual('../../lib/navigation/bounty-app-tab');
  const MY_POSTINGS = bountyAppTabPath('messages', 'myPostings');

  const completed = () => {
    mockBounty = { ...OPEN_AT_ACCEPT, status: 'completed', accepted_by: 'hunter-1' };
    mockOtherParty = { id: 'hunter-1', name: 'ana_hunts', avatar: null };
  };

  it('"Back to My Jobs" opens the poster\'s My Jobs, even with history to go back to', async () => {
    completed();
    mockHasRated.mockResolvedValue(true); // nothing left to rate: the primary is Back to My Jobs
    render(<BountyDashboard />);
    await screen.findByTestId('stage-action-back_to_jobs');
    fireEvent.press(screen.getByTestId('stage-action-back_to_jobs'));
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith(MY_POSTINGS);
    // router.canGoBack() is true in this harness: going back would land on
    // whatever opened the page, which is what the button used to do.
    expect(mockBack).not.toHaveBeenCalled();
  });

  it('"Skip and go to My Jobs" still goes back to the tab already underneath', async () => {
    completed();
    render(<BountyDashboard />);
    await screen.findByLabelText('Send rating');
    fireEvent.press(screen.getByTestId('stage-action-skip_rating'));
    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('"Keep waiting" still goes back', () => {
    mockBounty = { ...OPEN_AT_ACCEPT, created_at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() };
    render(<BountyDashboard />);
    fireEvent.press(screen.getByTestId('stage-action-keep_waiting'));
    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('with no history, going back falls through to My Jobs', async () => {
    // The page opened cold (a notification): "Keep waiting" has nothing to go
    // back to and lands on the same list the button above opens.
    const router = require('expo-router');
    const spy = jest.spyOn(router, 'useRouter').mockReturnValue({
      push: mockPush,
      replace: mockReplace,
      back: mockBack,
      canGoBack: () => false,
    });
    try {
      mockBounty = { ...OPEN_AT_ACCEPT, created_at: new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString() };
      render(<BountyDashboard />);
      fireEvent.press(screen.getByTestId('stage-action-keep_waiting'));
      expect(mockBack).not.toHaveBeenCalled();
      expect(mockReplace).toHaveBeenCalledWith(MY_POSTINGS);
    } finally {
      spy.mockRestore();
    }
  });
});
