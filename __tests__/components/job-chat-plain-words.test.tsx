/**
 * Whole-Job Test E2E-13: five of six personas didn't understand "escrow",
 * "bounty" or "hunter" in the job chat. This renders the REAL job chat
 * screen (app/tabs/bounty-thread/[bountyId].tsx) with the REAL timeline
 * cards, pinned card, job strip and status line, for both sides, in every
 * state a job's chat can be in, and checks everything a person can read or
 * hear (text and screen-reader labels):
 *   - no jargon (__tests__/helpers/jargon.ts);
 *   - no unresolved name: never "@user_unknown", "Your hunter" or "Unknown";
 *   - the server's own messages are never drawn as a bubble (by type).
 * Only the chat's frame (ChatDetailScreen) is replaced, by one that draws
 * what the thread hands it.
 */
import { render } from '@testing-library/react-native';
import React from 'react';
import { JARGON, JARGON_BEFORE_HIRE } from '../helpers/jargon';
import { lightTheme } from '../../lib/themes/lightTheme';
import { buildBountyThreadEvents } from '../../lib/utils/bounty-thread-events';

let mockThread: any;
let mockRole: 'poster' | 'hunter' = 'poster';
let mockHireAt: string | null = null;
let mockPairMessages: { senderId: string; createdAt: string; text: string; messageType: string }[] = [];
let mockChatProps: any = null;

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ bountyId: 'b1', role: mockRole, with: mockRole === 'poster' ? 'helper-1' : undefined }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
// The job chat now imports the call sheet (components/calls), whose PosterSheet reads safe-area insets.
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../hooks/useBountyThread', () => ({ useBountyThread: () => mockThread }));
jest.mock('../../hooks/useJobWorkspaceData', () => ({
  useHireTime: () => ({ at: mockHireAt, loaded: true }),
  useJobConversation: () => ({
    loaded: true, messagesKnown: true, messages: mockPairMessages, lastFromOther: null, firstTalk: null,
    awaitingReplySince: null, conversationId: null, reload: jest.fn(),
  }),
  useClosedOffers: () => ({ names: ['sam_fixes'], ready: true }),
}));
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => (mockRole === 'poster' ? 'poster-1' : 'helper-1') }));
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: null }) }));
jest.mock('../../hooks/useAcceptFunding', () => ({
  useAcceptFunding: () => ({ gate: { active: false }, ensureFunded: jest.fn(), handleAcceptFailure: jest.fn() }),
}));
jest.mock('../../hooks/useAcceptRequest', () => ({ useAcceptRequest: () => ({ handleAcceptRequest: jest.fn() }) }));
jest.mock('../../hooks/useRejectRequest', () => ({ useRejectRequest: () => ({ handleRejectRequest: jest.fn() }) }));
jest.mock('../../hooks/useApplicationDecisionVisit', () => ({ useApplicationDecisionVisit: () => ({ markEngaged: jest.fn() }) }));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ refreshFromApi: jest.fn() }) }));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/services/application-withdrawal', () => ({ discardApplication: jest.fn(), withdrawApplication: jest.fn() }));
jest.mock('../../lib/services/bounty-request-service', () => ({ bountyRequestService: { getAll: jest.fn() } }));
jest.mock('../../lib/services/supabase-messaging', () => ({}));
jest.mock('../../lib/utils/hunter-hidden-bounties', () => ({ hideBountyForHunter: jest.fn() }));
jest.mock('../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('expo-image', () => ({ Image: 'Image' }));
jest.mock('expo-linear-gradient', () => ({ LinearGradient: ({ children }: any) => children ?? null }));
jest.mock('../../components/accept-funding-gate', () => ({ AcceptFundingGate: () => null }));
jest.mock('../../components/bounty-inbox/submit-work-sheet', () => ({ SubmitWorkSheet: () => null }));
jest.mock('../../components/poster-review-modal', () => ({ PosterReviewModal: () => null }));
// The old chat opened this from "Raise dispute"; kept so the test also runs against the old screen.
jest.mock('../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));
jest.mock('../../components/ui/screen-loader', () => ({ ScreenLoader: () => null }));
// The chat's frame: draws the header name, everything the thread hands it, and each timeline card.
jest.mock('../../app/tabs/chat-detail-screen', () => {
  const { Text, View } = require('react-native');
  return {
    ChatDetailScreen: (props: any) => {
      mockChatProps = props;
      return (
        <View>
          <Text>{props.headerTitle ?? ''}</Text>
          <Text>{props.headerSubtitle ?? ''}</Text>
          {props.headerRight}
          {props.topBanner}
          {(props.timelineItems ?? []).map((item: any) => (
            <View key={item.id}>{item.render()}</View>
          ))}
          {props.aboveComposer}
          {props.composerOverride}
        </View>
      );
    },
  };
});

import BountyThreadRoute from '../../app/tabs/bounty-thread/[bountyId]';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();
const UNRESOLVED = /@user_|user_unknown|\bYour hunter\b|\bUnknown\b|\bHunter\b|\bPoster\b(?! )/;

type Scenario = {
  name: string;
  bounty?: Record<string, unknown>;
  request?: Record<string, unknown> | null;
  submission?: Record<string, unknown> | null;
  cancellation?: Record<string, unknown> | null;
  dispute?: Record<string, unknown> | null;
  paymentState?: 'released' | 'pending' | 'unknown' | null;
  pendingOfferCount?: number;
  conversation?: boolean;
  hireAt?: string | null;
  helperMessages?: boolean;
  forHonor?: boolean;
};

const HIRED = { status: 'in_progress', accepted_by: 'helper-1' };
const SCENARIOS: Scenario[] = [
  { name: 'open, an offer waiting', request: { status: 'pending' }, pendingOfferCount: 3 },
  { name: 'open, nobody has offered', request: null, pendingOfferCount: 0 },
  { name: 'offer turned down', request: { status: 'rejected', rejection_source: 'poster' } },
  { name: 'offer closed by the system', request: { status: 'rejected', rejection_source: 'system_expired' } },
  { name: 'someone else chosen', bounty: { status: 'in_progress', accepted_by: 'someone-else' }, request: { status: 'rejected' } },
  { name: 'hired, nobody has written', bounty: HIRED, request: { status: 'accepted' }, hireAt: ago(2) },
  { name: 'hired, helper silent', bounty: HIRED, request: { status: 'accepted' }, hireAt: ago(24 * 5) },
  { name: 'hired, helper writing', bounty: HIRED, request: { status: 'accepted' }, hireAt: ago(24 * 5), helperMessages: true },
  { name: 'hired, for honor', bounty: HIRED, request: { status: 'accepted' }, hireAt: ago(2), forHonor: true },
  { name: 'work sent', bounty: HIRED, request: { status: 'accepted' }, submission: { status: 'pending', proof_items: [{ type: 'image' }] } },
  { name: 'work sent again', bounty: HIRED, request: { status: 'accepted' }, submission: { status: 'pending', revision_count: 1 } },
  { name: 'changes asked for', bounty: HIRED, request: { status: 'accepted' }, submission: { status: 'revision_requested', poster_feedback: 'The left shelf wobbles' } },
  { name: 'approved, paying', bounty: { status: 'completed', accepted_by: 'helper-1', completed_at: ago(1) }, request: { status: 'accepted' }, submission: { status: 'approved' }, paymentState: 'pending' },
  { name: 'released', bounty: { status: 'completed', accepted_by: 'helper-1', completed_at: ago(1) }, request: { status: 'accepted' }, submission: { status: 'approved' }, paymentState: 'released' },
  { name: 'finished for honor', bounty: { status: 'completed', accepted_by: 'helper-1', completed_at: ago(1) }, request: { status: 'accepted' }, forHonor: true },
  { name: 'helper asked to cancel', bounty: { status: 'cancellation_requested', accepted_by: 'helper-1' }, request: { status: 'accepted' }, cancellation: { status: 'pending', requester_type: 'hunter', requesterType: 'hunter', reason: 'I hurt my back' } },
  { name: 'poster asked to cancel', bounty: { status: 'cancellation_requested', accepted_by: 'helper-1' }, request: { status: 'accepted' }, cancellation: { status: 'pending', requester_type: 'poster', requesterType: 'poster' } },
  { name: 'cancel accepted', bounty: { status: 'cancelled', accepted_by: 'helper-1' }, request: { status: 'accepted' }, cancellation: { status: 'accepted', requester_type: 'hunter', requesterType: 'hunter' } },
  { name: 'cancel turned down', bounty: HIRED, request: { status: 'accepted' }, cancellation: { status: 'rejected', requester_type: 'hunter', requesterType: 'hunter' } },
  { name: 'problem reported', bounty: HIRED, request: { status: 'accepted' }, dispute: { status: 'open', initiatorId: 'poster-1' } },
  { name: 'problem resolved', bounty: { status: 'completed', accepted_by: 'helper-1', completed_at: ago(1) }, request: { status: 'accepted' }, dispute: { status: 'resolved', initiatorId: 'helper-1', resolvedAt: ago(2) }, paymentState: 'released' },
  { name: 'job cancelled', bounty: { status: 'cancelled' }, request: { status: 'pending' } },
];

function setUp(role: 'poster' | 'hunter', sc: Scenario, otherName: string | null) {
  mockRole = role;
  mockHireAt = sc.hireAt ?? null;
  mockPairMessages = sc.helperMessages ? [{ senderId: 'helper-1', createdAt: ago(1), text: 'On my way', messageType: 'text' }] : [];
  const bounty = {
    id: 'b1', title: 'Fix the garden fence', amount: 45, is_for_honor: !!sc.forHonor,
    poster_id: 'poster-1', status: 'open', accepted_by: null, created_at: ago(24 * 7), username: '@user_unknown',
    location: 'Elm Street', work_type: 'in_person', ...sc.bounty,
  };
  const request = sc.request === null ? null : {
    id: 'r1', bounty_id: 'b1', hunter_id: 'helper-1', status: 'pending', message: 'I have the tools',
    created_at: ago(24 * 6), updated_at: ago(24 * 5), accepted_at: ago(24 * 5), ...sc.request,
  };
  const submission = sc.submission ? { id: 's1', hunter_id: 'helper-1', message: 'All done', submitted_at: ago(3), ...sc.submission } : null;
  const cancellation = sc.cancellation ? { id: 'c1', created_at: ago(4), updated_at: ago(3), ...sc.cancellation } : null;
  const dispute = sc.dispute ? { id: 'd1', createdAt: ago(4), reason: 'Not finished', ...sc.dispute } : null;
  const events = buildBountyThreadEvents({ role, viewerId: role === 'poster' ? 'poster-1' : 'helper-1', bounty, request, submission, cancellation, dispute } as any);
  mockThread = {
    bounty, request, submission, cancellation, dispute,
    hasActiveDispute: !!dispute && (dispute.status === 'open' || dispute.status === 'under_review'),
    counterpart: { id: role === 'poster' ? 'helper-1' : 'poster-1', name: otherName, avatar: null },
    pendingOfferCount: sc.pendingOfferCount ?? null,
    paymentState: sc.paymentState ?? null,
    events,
    conversation: sc.conversation === false ? null : { id: 'conv-1', participantIds: ['poster-1', 'helper-1'] },
    setConversation: jest.fn(),
    readyAt: null,
    loading: false,
    error: null,
    refresh: jest.fn(),
    otherJobs: [],
  };
}

/** Every string a person can read or hear in the rendered tree. */
function everythingSaid(tree: any): string[] {
  const out: string[] = [];
  const walk = (node: any) => {
    if (node == null) return;
    if (typeof node === 'string') return void out.push(node);
    if (Array.isArray(node)) return node.forEach(walk);
    const p = node.props ?? {};
    for (const key of ['accessibilityLabel', 'accessibilityHint', 'placeholder']) if (typeof p[key] === 'string') out.push(p[key]);
    walk(node.children);
  };
  walk(tree);
  return out.map((t) => t.trim()).filter(Boolean);
}

/** The poster's own words for a bounty nobody has been hired for; the rule for every other stage. */
const jargonFor = (role: 'poster' | 'hunter', sc: Scenario) =>
  role === 'poster' && !sc.bounty ? JARGON_BEFORE_HIRE : JARGON;

describe.each(['poster', 'hunter'] as const)('job chat, %s side', (role) => {
  it.each(SCENARIOS.map((sc) => [sc.name, sc] as const))('%s: plain words, real names', (_name, sc) => {
    setUp(role, sc, role === 'poster' ? 'ana_helps' : 'lee_posts');
    const said = everythingSaid(render(<BountyThreadRoute />).toJSON());
    expect(said.length).toBeGreaterThan(3);
    const jargon = said.filter((t) => jargonFor(role, sc).test(t));
    expect(jargon).toEqual([]);
    expect(said.filter((t) => UNRESOLVED.test(t))).toEqual([]);
  });

  it.each(SCENARIOS.map((sc) => [sc.name, sc] as const))(
    "%s: with the other person's name not found, neutral words, never a placeholder",
    (_name, sc) => {
      setUp(role, sc, null);
      const said = everythingSaid(render(<BountyThreadRoute />).toJSON());
      expect(said.filter((t) => jargonFor(role, sc).test(t))).toEqual([]);
      expect(said.filter((t) => UNRESOLVED.test(t))).toEqual([]);
      expect(said.join(' ')).toMatch(role === 'poster' ? /your helper/i : /the poster/i);
    }
  );

  it('asks the chat not to draw server messages as bubbles', () => {
    setUp(role, SCENARIOS[5], 'someone');
    render(<BountyThreadRoute />);
    expect(mockChatProps.hideServerMessages).toBe(true);
  });

  it('offers "See the job", never "Manage bounty" or "Raise dispute"', () => {
    setUp(role, SCENARIOS[5], 'someone');
    const said = everythingSaid(render(<BountyThreadRoute />).toJSON());
    expect(said).toContain('See the job');
    expect(said.join(' ')).not.toMatch(/Manage bounty|Raise dispute|View dispute|Bounty details/);
  });
});

// #1166: neither person could see, in the chat where they arrange it, when the job is.
describe.each(['poster', 'hunter'] as const)("the job's time in the chat, %s side", (role) => {
  const strip = (scenario: string, bounty: Record<string, unknown>) => {
    const sc = SCENARIOS.find((s) => s.name === scenario)!;
    setUp(role, { ...sc, bounty: { ...sc.bounty, ...bounty } }, 'someone');
    return render(<BountyThreadRoute />).queryByTestId('job-strip-when');
  };
  const ASAP = { schedule_type: 'asap', timeline: '' };

  it.each(['open, an offer waiting', 'hired, nobody has written', 'helper asked to cancel'])('%s: under the header', (name) => {
    expect(strip(name, ASAP)?.props).toMatchObject({ accessibilityLabel: 'When: Needed ASAP', children: 'Needed ASAP' });
  });

  it.each(['released', 'job cancelled'])('%s: gone, there is no time left to keep', (name) => {
    expect(strip(name, ASAP)).toBeNull();
  });

  it('no time given: no empty line', () => {
    expect(strip('hired, nobody has written', { timeline: '' })).toBeNull();
  });

  it('the card for the posted job carries it too', () => {
    const sc = SCENARIOS.find((s) => s.name === 'open, an offer waiting')!;
    setUp(role, { ...sc, bounty: { ...ASAP } }, 'someone');
    const said = everythingSaid(render(<BountyThreadRoute />).toJSON());
    // Where and when, side by side, as the card draws its rows.
    expect(said.join(' ')).toMatch(/Where[\s\S]{0,10}Elm Street[\s\S]{0,10}When[\s\S]{0,10}Needed ASAP/);
  });
});

describe('job chat, poster side, cancelled', () => {
  it('"The job was cancelled" links to the job page for the money, and says nothing about money itself', () => {
    setUp('poster', SCENARIOS.find((s) => s.name === 'cancel accepted')!, 'ana_helps');
    const said = everythingSaid(render(<BountyThreadRoute />).toJSON());
    expect(said).toContain('The job was cancelled');
    expect(said).toContain('See the job for where your money is');
    expect(said.join(' ')).not.toMatch(/returned|refund/i);
  });
});

// #1099: the status row under the header and the pinned "Waiting for …" card
// both said "Ana is working on your job." on one screen. The card now keeps
// its label and money line, and is left out when that would be all it says.
describe('job chat: the status row is said once (#1099)', () => {
  const statusLine = (view: ReturnType<typeof render>) =>
    [view.getByTestId('thread-stage-line').props.children].flat().join('');

  it.each(['hired, nobody has written', 'hired, helper silent', 'hired, helper writing', 'hired, for honor'])(
    'poster, %s: the sentence appears once',
    (name) => {
      setUp('poster', SCENARIOS.find((s) => s.name === name)!, 'ana_helps');
      const view = render(<BountyThreadRoute />);
      const line = statusLine(view);
      const said = everythingSaid(view.toJSON());
      expect(said.filter((t) => t === line)).toHaveLength(1);
    }
  );

  it('poster, hired, paid job: the waiting card still says where the money is', () => {
    setUp('poster', SCENARIOS.find((s) => s.name === 'hired, helper writing')!, 'ana_helps');
    const view = render(<BountyThreadRoute />);
    const card = view.queryByTestId('pinned-waiting');
    expect(card).not.toBeNull();
    expect(everythingSaid(card).join(' ')).toMatch(/\$45/);
  });

  it('hunter, work sent: the card keeps the money line, not the repeated sentence', () => {
    setUp('hunter', SCENARIOS.find((s) => s.name === 'work sent')!, 'lee_posts');
    const view = render(<BountyThreadRoute />);
    const card = view.queryByTestId('pinned-waiting');
    expect(card).not.toBeNull();
    expect(everythingSaid(card).join(' ')).toMatch(/\$45 is still held/);
  });

  it.each((['poster', 'hunter'] as const).flatMap((role) => SCENARIOS.map((sc) => [role, sc.name, sc] as const)))(
    '%s, %s: the pinned card never repeats the status row',
    (role, _name, sc) => {
      setUp(role, sc, role === 'poster' ? 'ana_helps' : 'lee_posts');
      const view = render(<BountyThreadRoute />);
      const row = view.queryByTestId('thread-stage-line');
      const card = view.queryByTestId('pinned-waiting') ?? view.queryByTestId('pinned-next-step');
      if (!row || !card) return;
      const line = [row.props.children].flat().join('').trim().replace(/\.$/, '').toLowerCase();
      const cardSaid = everythingSaid(card).map((t) => t.replace(/\.$/, '').toLowerCase());
      expect(cardSaid).not.toContain(line);
    }
  );
});
