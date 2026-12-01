/**
 * One job, one stage, on every surface (refactor/single-job-stage).
 *
 * For every fixture state, from both sides, the job page, My Jobs, Home's
 * "Your jobs" and the job chat must name the same moment (stageKey) on the
 * same step, and say it in the same words. Each fixture is the server's records for one job: the job
 * row, the offers, the latest submission, an open report, a pending request
 * to cancel, when the helper was chosen and when they last wrote.
 *
 *  - My Jobs: the real builder (lib/my-jobs/build-my-jobs.ts), fed the way
 *    hooks/useMyJobsData feeds it.
 *  - Home: the real "Your jobs" section (components/home/your-jobs-section.tsx)
 *    rendered from that builder's jobs, as components/bounty-feed.tsx does;
 *    its step line and next line are read from the screen. (On code from
 *    before "Your jobs", Home's swipe card is rendered instead, so the check
 *    can be run there to show Home disagreed.)
 *  - The chat: the real route (app/tabs/bounty-thread/[bountyId].tsx)
 *    rendered with its data hooks answering from the fixture; the status
 *    row's text is read from the screen and jobStage is watched for its key.
 *  - The job page: the call the poster page and the helper pages make, from
 *    the reads useBountyLifecycle returns. It is the reference the other two
 *    are held to. (Rendering the pages needs some thirty unrelated mocks; the
 *    inputs they pass are the lifecycle snapshot's, unchanged.)
 *
 * The file also loads on code from before jobStage (the module mock is
 * virtual and the page reference falls back to the side mappers, with the
 * poster page's old inline "hired" fallback), so the words check can be run
 * there to show it fails.
 */
import { render, within } from '@testing-library/react-native';
import React from 'react';
import { FOCUS_POLICY } from '../../lib/constants/focus-policy';
import { buildMyJobs, type BuildMyJobsInput } from '../../lib/my-jobs/build-my-jobs';
import type { BountyRequestWithDetails } from '../../lib/services/bounty-request-service';
import type { CompletionSubmission } from '../../lib/services/completion-service';
import type { Bounty } from '../../lib/services/database.types';
import type { Conversation } from '../../lib/types';
import { lightTheme } from '../../lib/themes/lightTheme';
import { resolveBountyLifecycle, type BountyLifecycleInput } from '../../lib/utils/bounty-lifecycle';
import { lastPersonMessageAt, resolveHiredPhase, type ThreadMessage } from '../../lib/utils/hired-phase';
import type { JobStep } from '../../lib/utils/job-steps';
import { bountyHoldsUnreleasedEscrow } from '../../lib/utils/payment-architecture';
import type { StageKey } from '../../lib/utils/stage-copy-types';

// ── Watch jobStage: what the chat's status row was given ──────────────────
const mockStageCalls: { role: string; stageKey: StageKey; step: JobStep }[] = [];
jest.mock(
  '../../lib/utils/job-stage',
  () => {
    let actual: any;
    try {
      actual = jest.requireActual('../../lib/utils/job-stage');
    } catch {
      return {};
    }
    return {
      ...actual,
      jobStage: (role: string, inputs: unknown) => {
        const out = actual.jobStage(role, inputs);
        mockStageCalls.push({ role, stageKey: out.stageKey, step: out.step });
        return out;
      },
    };
  },
  { virtual: true }
);

// ── The chat route's data, answering from the fixture ─────────────────────
let mockThread: any;
let mockParams: Record<string, string> = {};
let mockViewer = 'poster-1';
let mockHire: { at: string | null; loaded: boolean } = { at: null, loaded: true };
let mockMessages: ThreadMessage[] = [];

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
// The job chat now imports the call sheet (components/calls), whose PosterSheet reads safe-area insets.
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../hooks/useBountyThread', () => ({ useBountyThread: () => mockThread }));
jest.mock('../../hooks/useJobWorkspaceData', () => ({
  useHireTime: () => mockHire,
  useJobConversation: () => ({
    loaded: true,
    messagesKnown: true,
    messages: mockMessages,
    lastFromOther: null,
    firstTalk: null,
    awaitingReplySince: null,
    conversationId: null,
    reload: jest.fn(),
  }),
  useClosedOffers: () => ({ names: [], ready: true }),
}));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => mockViewer }));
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
jest.mock('../../lib/services/application-withdrawal', () => ({ discardApplication: jest.fn(), withdrawApplication: jest.fn() }));
jest.mock('../../lib/services/bounty-request-service', () => ({ bountyRequestService: { getAll: jest.fn() } }));
jest.mock('../../lib/services/supabase-messaging', () => ({ getOrCreateJobThread: jest.fn(), getOrCreateConversation: jest.fn() }));
jest.mock('../../lib/utils/hunter-hidden-bounties', () => ({ hideBountyForHunter: jest.fn() }));
jest.mock('../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../components/accept-funding-gate', () => ({ AcceptFundingGate: () => null }));
jest.mock('../../components/bounty-inbox/interactive-message-card', () => ({ InteractiveMessageCard: () => null }));
jest.mock('../../components/bounty-inbox/submit-work-sheet', () => ({ SubmitWorkSheet: () => null }));
jest.mock('../../components/poster-review-modal', () => ({ PosterReviewModal: () => null }));
jest.mock('../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));
jest.mock('../../components/ui/screen-loader', () => ({ ScreenLoader: () => null }));
jest.mock('../../app/tabs/chat-detail-screen', () => ({
  ChatDetailScreen: ({ topBanner }: { topBanner: React.ReactNode }) => <>{topBanner}</>,
}));

import BountyThreadRoute from '../../app/tabs/bounty-thread/[bountyId]';
import { describeHunterStage } from '../../lib/utils/hunter-stage-copy';
import { describePosterStage } from '../../lib/utils/poster-stage-copy';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const jobStage: ((...a: any[]) => any) | undefined = require('../../lib/utils/job-stage').jobStage;

// ── Fixtures: the server's records for one job ────────────────────────────

const POSTER = 'poster-1';
const HELPER = 'h1';
const OTHER = 'h2';
const NOW = new Date('2026-11-21T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

interface Fixture {
  bounty: Partial<Bounty> & { status: string };
  /** The helper's own offer (bounty_requests row). */
  request: { status: 'pending' | 'accepted' | 'rejected'; rejection_source?: string | null; accepted_at?: string | null } | null;
  /** Other pending offers on the job. */
  otherOffers?: number;
  submission?: { status: string; submitted_at?: string; poster_feedback?: string | null } | null;
  dispute?: { initiatorId: string } | null;
  cancellation?: { requesterType: 'poster' | 'hunter' } | null;
  /** When the helper last wrote, if ever. */
  helperWroteAt?: string | null;
  /** The stage each side should be on. Null: that side has no such job. */
  expect: { poster: StageKey | null; hunter: StageKey | null };
}

const hiredRow = { status: 'in_progress', accepted_by: HELPER, funding_mode: 'at_accept' } as const;
const hiredOffer = { status: 'accepted' as const, accepted_at: hoursAgo(2) };

const FIXTURES: Record<string, Fixture> = {
  'just posted, no offers': {
    bounty: { status: 'open', funding_mode: 'at_accept', created_at: hoursAgo(3) },
    request: null,
    expect: { poster: 'posted', hunter: null },
  },
  'offers are in (the helper offered)': {
    bounty: { status: 'open', funding_mode: 'at_accept', created_at: hoursAgo(30) },
    request: { status: 'pending' },
    otherOffers: 1,
    expect: { poster: 'choosing', hunter: 'choosing' },
  },
  'someone else was chosen': {
    bounty: { status: 'in_progress', accepted_by: OTHER, funding_mode: 'at_accept' },
    request: { status: 'rejected', rejection_source: 'system_bounty_closed' },
    expect: { poster: null, hunter: 'not_chosen' },
  },
  'the poster said no to the offer': {
    bounty: { status: 'open', funding_mode: 'at_accept', created_at: hoursAgo(30) },
    request: { status: 'rejected', rejection_source: 'poster' },
    expect: { poster: null, hunter: 'not_chosen' },
  },
  'hired, not a word yet': {
    bounty: hiredRow,
    request: hiredOffer,
    expect: { poster: 'hired', hunter: 'hired' },
  },
  'hired, the helper wrote': {
    bounty: hiredRow,
    request: hiredOffer,
    helperWroteAt: hoursAgo(1),
    expect: { poster: 'working', hunter: 'working' },
  },
  'hired, silent past the threshold': {
    bounty: hiredRow,
    request: { status: 'accepted', accepted_at: hoursAgo((FOCUS_POLICY.silenceThresholdHours ?? 48) + 24) },
    expect: { poster: 'silent', hunter: 'silent' },
  },
  'the poster asked for a change': {
    bounty: hiredRow,
    request: hiredOffer,
    submission: { status: 'revision_requested', poster_feedback: 'A bit to the left' },
    helperWroteAt: hoursAgo(1),
    expect: { poster: 'change_requested', hunter: 'change_requested' },
  },
  'work sent, being checked': {
    bounty: hiredRow,
    request: hiredOffer,
    submission: { status: 'pending', submitted_at: hoursAgo(1) },
    helperWroteAt: hoursAgo(1),
    expect: { poster: 'reviewing', hunter: 'reviewing' },
  },
  'approved, the job row not finished yet': {
    bounty: hiredRow,
    request: hiredOffer,
    submission: { status: 'approved', submitted_at: hoursAgo(1) },
    helperWroteAt: hoursAgo(1),
    expect: { poster: 'paying', hunter: 'paying' },
  },
  'finished and released': {
    bounty: { status: 'completed', accepted_by: HELPER, funding_mode: 'at_accept', completed_at: hoursAgo(1) },
    request: hiredOffer,
    submission: { status: 'approved', submitted_at: hoursAgo(3) },
    expect: { poster: 'finished', hunter: 'finished' },
  },
  'a problem was reported': {
    bounty: hiredRow,
    request: hiredOffer,
    dispute: { initiatorId: POSTER },
    expect: { poster: 'paused', hunter: 'paused' },
  },
  'the helper asked to cancel': {
    bounty: hiredRow,
    request: hiredOffer,
    cancellation: { requesterType: 'hunter' },
    expect: { poster: 'cancel_requested', hunter: 'cancel_requested' },
  },
  'the poster asked to cancel': {
    bounty: hiredRow,
    request: hiredOffer,
    cancellation: { requesterType: 'poster' },
    expect: { poster: 'cancel_requested', hunter: 'cancel_requested' },
  },
  'the job was cancelled': {
    bounty: { status: 'cancelled', funding_mode: 'at_accept' },
    request: { status: 'pending' },
    expect: { poster: 'closed', hunter: 'closed' },
  },
};

function bountyRow(f: Fixture): Bounty {
  return {
    id: 'job-1',
    title: 'Fix the gate',
    description: '',
    amount: 60,
    is_for_honor: false,
    location: '',
    poster_id: POSTER,
    created_at: hoursAgo(72),
    accepted_by: null,
    ...f.bounty,
  } as unknown as Bounty;
}

function submissionRow(f: Fixture): CompletionSubmission | null {
  return f.submission
    ? ({ id: 's1', bounty_id: 'job-1', hunter_id: HELPER, proof_items: [], message: 'Done', ...f.submission } as unknown as CompletionSubmission)
    : null;
}

function helperMessages(f: Fixture): ThreadMessage[] {
  return f.helperWroteAt ? [{ senderId: HELPER, createdAt: f.helperWroteAt, text: 'On my way', messageType: 'text' }] : [];
}

/** The overlays every surface resolves with (useBountyLifecycle, useMyJobsData). */
function overlays(f: Fixture, b: Bounty): Partial<BountyLifecycleInput> {
  return {
    hasDispute: !!f.dispute,
    hasCancellationRequest: !!f.cancellation,
    cancellationRequestedByRole: f.cancellation?.requesterType ?? null,
    paymentState: bountyHoldsUnreleasedEscrow(b as any) ? 'held' : 'released',
  };
}

function requestRow(f: Fixture, b: Bounty): BountyRequestWithDetails {
  return {
    id: 'r1',
    bounty_id: 'job-1',
    hunter_id: HELPER,
    created_at: hoursAgo(40),
    updated_at: hoursAgo(2),
    rejection_source: null,
    ...f.request,
    bounty: b,
  } as unknown as BountyRequestWithDetails;
}

function offersFor(f: Fixture, b: Bounty): BountyRequestWithDetails[] {
  const rows: BountyRequestWithDetails[] = [];
  if (f.request?.status === 'pending' && b.status === 'open') rows.push(requestRow(f, b));
  for (let i = 0; i < (f.otherOffers ?? 0); i++) {
    rows.push({ id: `other-${i}`, bounty_id: 'job-1', hunter_id: `x${i}`, status: 'pending', created_at: hoursAgo(5), bounty: b } as any);
  }
  return rows;
}

function phaseFor(f: Fixture, b: Bounty) {
  if (b.status !== 'in_progress' || !b.accepted_by) return null;
  return resolveHiredPhase({
    hiredAt: f.request?.accepted_at ?? null,
    helperLastMessageAt: lastPersonMessageAt(helperMessages(f), HELPER),
    thresholdHours: FOCUS_POLICY.silenceThresholdHours,
    now: NOW,
  });
}

// ── The three surfaces ────────────────────────────────────────────────────

type Side = 'poster' | 'hunter';
interface Said {
  stageKey: StageKey | undefined;
  step: JobStep | undefined;
}

/** The job page: the snapshot useBountyLifecycle returns, passed on as the pages pass it. */
function jobPage(side: Side, f: Fixture): Said & { headline: string; stageLine: string; nextLabel: string | null } {
  const b = bountyRow(f);
  const sub = submissionRow(f);
  const viewerId = side === 'poster' ? POSTER : HELPER;
  const offerCount = side === 'poster' ? offersFor(f, b).length : 0;
  const lifecycle = resolveBountyLifecycle({
    bounty: b as any,
    role: side,
    viewerId,
    requestStatus: side === 'hunter' ? f.request?.status ?? null : null,
    requestRejectionSource: side === 'hunter' ? f.request?.rejection_source ?? null : null,
    submissionStatus: sub?.status ?? null,
    submissionIsMine: side === 'hunter' && !!sub,
    applicationCount: offerCount,
    submittedAt: (sub as any)?.submitted_at ?? null,
    now: NOW,
    ...overlays(f, b),
  });
  const phase = phaseFor(f, b);
  const hiredAt = f.request?.accepted_at ?? null;
  const disputeOpenedByViewer = f.dispute ? f.dispute.initiatorId === viewerId : null;
  const cancellation = f.cancellation ? { requesterType: f.cancellation.requesterType } : null;
  const hiredWorking = b.status === 'in_progress' && !!b.accepted_by;
  const posterInput = {
    bounty: b as any,
    lifecycle,
    helperName: b.accepted_by ? 'Ana' : null,
    applicantCount: offerCount,
    submission: sub as any,
    hasDispute: !!f.dispute,
    disputeOpenedByViewer,
    cancellation,
    openJobCharge: b.status === 'open' && !b.accepted_by ? 'not_charged' : null,
    hired: phase ? { ...phase, hiredAt, othersClosed: [] } : null,
    hiredAt,
    now: NOW,
  };
  const hunterInput = {
    bounty: b as any,
    lifecycle,
    posterName: 'Lee',
    requestStatus: f.request?.status ?? null,
    requestRejectionSource: f.request?.rejection_source ?? null,
    submission: sub as any,
    hasDispute: !!f.dispute,
    disputeOpenedByViewer,
    cancellation,
    hired: phase ? { phase: phase.phase, silentSince: phase.silentSince } : null,
    now: NOW,
  };
  if (jobStage) {
    const out = jobStage(side, side === 'poster' ? posterInput : hunterInput);
    return { stageKey: out.stageKey, step: out.step, headline: out.headline, stageLine: out.view.stage, nextLabel: out.nextAction?.label ?? null };
  }
  // Before jobStage: the pages called the mappers, the poster page with its
  // own fallback to "hired" while the phase reads weren't in.
  const old: any =
    side === 'poster'
      ? describePosterStage({
          ...posterInput,
          hired:
            posterInput.hired ?? (hiredWorking ? { phase: 'hired', hiredAt, silentSince: null, othersClosed: [] } : null),
        } as any)
      : describeHunterStage(hunterInput as any, NOW);
  return { stageKey: old.stageKey, step: old.step, headline: old.now, stageLine: old.stage, nextLabel: old.primary?.label ?? null };
}

/** What hooks/useMyJobsData hands lib/my-jobs/build-my-jobs for this job. */
function myJobsInput(side: Side, f: Fixture): BuildMyJobsInput {
  const b = bountyRow(f);
  const sub = submissionRow(f);
  const viewerId = side === 'poster' ? POSTER : HELPER;
  const offers = offersFor(f, b);
  const req = f.request ? requestRow(f, b) : null;
  // The pair's conversation summary, as get_conversation_summaries returns it.
  const conv = {
    id: 'c1',
    isGroup: false,
    name: side === 'poster' ? 'Ana' : 'Lee',
    bountyId: 'job-1',
    participantIds: [POSTER, HELPER],
    myLastMessageAt: side === 'hunter' ? f.helperWroteAt ?? null : null,
    otherLastMessageAt: side === 'poster' ? f.helperWroteAt ?? null : null,
  } as Conversation;
  const input: BuildMyJobsInput & { getOverlay?: unknown } = {
    viewerId,
    postedBounties: side === 'poster' ? [b] : [],
    hunterRequests: side === 'hunter' && req ? [req] : [],
    pendingApplicationsByBounty: new Map([['job-1', offers]]),
    conversations: b.accepted_by === HELPER ? [conv] : [],
    publicNames: new Map([
      [HELPER, 'Ana'],
      [POSTER, 'Lee'],
    ]),
    now: NOW,
    getSubmission: () => sub,
    getOverlay: (row: Bounty) => overlays(f, row),
    getHireTime: () => f.request?.accepted_at ?? null,
    getLifecycle: (row, variant) =>
      resolveBountyLifecycle({
        bounty: row as any,
        role: variant === 'owner' ? 'poster' : 'hunter',
        viewerId,
        requestStatus: variant === 'hunter' ? req?.status ?? null : null,
        requestRejectionSource: variant === 'hunter' ? (req as any)?.rejection_source ?? null : null,
        submissionStatus: sub?.status ?? null,
        submissionIsMine: variant === 'hunter' && !!sub,
        applicationCount: variant === 'owner' ? offers.length : 0,
        submittedAt: (sub as any)?.submitted_at ?? null,
        now: NOW,
        ...overlays(f, row),
      }),
  };
  return input;
}

/** My Jobs: the card (or the "Your offers" entry) for this job. */
function myJobs(side: Side, f: Fixture): Said & { text: string } {
  const model = buildMyJobs(myJobsInput(side, f));
  const job = model.jobs.find((j) => j.bountyId === 'job-1');
  const offer = model.offers.find((o) => o.bountyId === 'job-1' && o.status !== 'chosen');
  const entry: any = job ?? offer;
  if (!entry) throw new Error('My Jobs has no entry for this job');
  return { stageKey: entry.stageKey, step: entry.step, text: job ? job.status.text : offer!.statusText };
}

/** Home: this job's "Your jobs" row, as the screen shows it. Null: Home lists no row for it. */
function home(side: Side, f: Fixture): { stepLine: string; nextLine: string } | null {
  let section: any = null;
  let rowsFor: any = null;
  try {
    section = require('../../components/home/your-jobs-section');
    rowsFor = require('../../lib/my-jobs/home-your-jobs');
  } catch {
    section = null;
  }
  const textOf = (node: { props: { children?: unknown } }) => [node.props.children].flat().join('');
  if (section && rowsFor) {
    const model = buildMyJobs(myJobsInput(side, f));
    const rows = rowsFor.homeYourJobs(model.jobs, NOW);
    const view = render(
      <section.YourJobsSection state="ready" rows={rows} onOpenJob={jest.fn()} onSeeAll={jest.fn()} onRetry={jest.fn()} />
    );
    const row = view.queryByTestId('your-job-row-job-1');
    const out = row
      ? { stepLine: textOf(within(row).getByTestId('your-job-row-step')), nextLine: textOf(within(row).getByTestId('your-job-row-next')) }
      : null;
    view.unmount();
    return out;
  }
  // Before "Your jobs": Home's swipe card, for the poster's open and
  // in-progress jobs, with its own three stages (components/bounty-feed.tsx
  // loadMyActiveBounties on main 81d4dff1).
  const b = bountyRow(f);
  if (side !== 'poster' || (b.status !== 'open' && b.status !== 'in_progress')) return null;
  const { MyBountyProgressBanner } = require('../../components/my-bounty-progress-banner');
  const stage = b.status === 'open' ? 'open' : submissionRow(f)?.status === 'pending' ? 'review' : 'in_progress';
  const view = render(<MyBountyProgressBanner bounty={b} stage={stage} onPress={jest.fn()} />);
  const words = view.UNSAFE_root.findAll((n: any) => typeof n.props?.children === 'string').map((n: any) => n.props.children).join(' · ');
  view.unmount();
  return { stepLine: words, nextLine: words };
}

/** Over: Home lists them only while recent. */
const OVER_KEYS: ReadonlySet<StageKey> = new Set<StageKey>(['releasing', 'finished', 'closed', 'not_chosen']);

/** The chat: the status row for this job's thread. */
function chat(side: Side, f: Fixture): Said & { line: string | null } {
  const b = bountyRow(f);
  const sub = submissionRow(f);
  mockViewer = side === 'poster' ? POSTER : HELPER;
  mockParams = side === 'poster' ? { bountyId: 'job-1', role: 'poster', with: HELPER } : { bountyId: 'job-1', role: 'hunter' };
  mockHire = { at: f.request?.accepted_at ?? null, loaded: true };
  mockMessages = helperMessages(f);
  mockThread = threadFor(f, b, sub, side, f.cancellation ? { id: 'x1', status: 'pending', requesterType: f.cancellation.requesterType } : null);
  mockStageCalls.length = 0;
  const view = render(<BountyThreadRoute />);
  const row = view.queryByTestId('thread-stage-line');
  const line = row ? [row.props.children].flat().join('') : null;
  view.unmount();
  const last = mockStageCalls.filter((c) => c.role === side).pop();
  return { stageKey: last?.stageKey, step: last?.step, line };
}

function threadFor(f: Fixture, b: Bounty, sub: CompletionSubmission | null, side: Side, cancellation: unknown) {
  return {
    bounty: b,
    request: f.request ? requestRow(f, b) : null,
    submission: sub,
    counterpart: side === 'poster' ? { id: HELPER, name: 'Ana', avatar: null } : { id: POSTER, name: 'Lee', avatar: null },
    pendingOfferCount: side === 'poster' && b.status === 'open' ? offersFor(f, b).length : null,
    events: [],
    hasActiveDispute: !!f.dispute,
    dispute: f.dispute ? { id: 'd1', initiatorId: f.dispute.initiatorId } : null,
    // The thread loads the job's latest cancellation, whatever its status.
    cancellation,
    paymentState: b.status === 'completed' ? 'released' : null,
    conversation: null,
    setConversation: jest.fn(),
    loading: false,
    error: null,
    refresh: jest.fn(),
    otherJobs: [],
  };
}

beforeAll(() => {
  jest.useFakeTimers({ now: NOW });
});
afterAll(() => {
  jest.useRealTimers();
});

describe.each(Object.entries(FIXTURES))('%s', (_label, f) => {
  for (const side of ['poster', 'hunter'] as const) {
    const expected = f.expect[side];
    if (!expected) continue;

    it(`${side}: the job page, My Jobs and the chat all say "${expected}", on the same step`, () => {
      const page = jobPage(side, f);
      expect(page.stageKey).toBe(expected);
      const card = myJobs(side, f);
      const thread = chat(side, f);
      expect({ stageKey: card.stageKey, step: card.step }).toEqual({ stageKey: page.stageKey, step: page.step });
      expect({ stageKey: thread.stageKey, step: thread.step }).toEqual({ stageKey: page.stageKey, step: page.step });
    });

    it(`${side}: Home's "Your jobs" row prints the job page's step line and next step`, () => {
      const page = jobPage(side, f);
      const row = home(side, f);
      // Every live job the viewer posted or was chosen for has a row; a job
      // that's over has one only in its first 7 days (none of these fixtures
      // say when a cancelled job closed, so it has none); an offer has none.
      const isJob = side === 'poster' || f.request?.status === 'accepted';
      if (isJob && !OVER_KEYS.has(expected)) expect(row).not.toBeNull();
      if (!row) return;
      expect(row.stepLine).toBe(page.stageLine);
      const said = [page.headline.replace(/\.$/, '')];
      if (page.nextLabel) said.push(`Next: ${page.nextLabel}`);
      expect(said).toContain(row.nextLine);
    });

    it(`${side}: My Jobs and the chat say it in the job page's words`, () => {
      const page = jobPage(side, f);
      // A card's status is the headline as a line: "3 people want to help".
      expect(myJobs(side, f).text).toBe(page.headline.replace(/\.$/, ''));
      expect(chat(side, f).line).toBe(page.headline);
    });
  }
});

it('a declined request to cancel is not an open one: the chat stays on the job’s own stage', () => {
  // Before: the chat passed the thread's latest cancellation, whatever its
  // status, so a turned-down request still read "Ana asked to cancel".
  const f = FIXTURES['hired, the helper wrote'];
  const b = bountyRow(f);
  mockViewer = POSTER;
  mockParams = { bountyId: 'job-1', role: 'poster', with: HELPER };
  mockHire = { at: f.request?.accepted_at ?? null, loaded: true };
  mockMessages = helperMessages(f);
  mockThread = threadFor(f, b, null, 'poster', { id: 'x1', status: 'rejected', requesterType: 'hunter' });
  const view = render(<BountyThreadRoute />);
  expect([view.getByTestId('thread-stage-line').props.children].flat().join('')).toBe('Ana is working on your job.');
  view.unmount();
});
