/**
 * What the hunter sees at each step of a job they offered to do (Focus-first
 * "both sides" handoff, screens H.1–H.10, X.1, X.2, X.4). Pure, like its
 * poster twin (poster-stage-copy.ts), and built on the same resolved
 * lifecycle, so the hunter's workspace, My Jobs and the job thread agree.
 *
 * Money: every take-home, fee and fee percentage comes from
 * calculateHunterEarnings (the design's $80 → $72 at 10% is sample data).
 * Before the poster approves, the copy says the money is held and the hunter
 * is not paid yet; after, that it was released to their Bounty wallet. It
 * never says a wallet credit was paid to a bank.
 *
 * Copy is the handoff's with live names and amounts. Gaps, recorded in the PR:
 *  - When the poster chooses someone else, each other helper gets one
 *    offer_not_chosen notice (fn_notify_offer_not_chosen, in the hire's own
 *    transaction) and X.1 says so.
 *  - DESIGN-GAP: "has seen your offer" stays hidden while application_viewed
 *    is analytics only.
 *  - "We'll tell you either way" shows on the offer screens (H.2 and the feed's
 *    job detail) only behind FOCUS_POLICY.othersToldOnHire: no notification is
 *    sent yet when the poster chooses someone else (prompt 7 builds it and
 *    turns the flag on). H.3 still leaves it out. "has seen your offer" stays
 *    hidden while application_viewed is analytics only.
 *  - DESIGN-GAP: "You're mounting Jordan's TV today" (H.7) becomes "You're doing
 *    {Poster}'s job": the verb is job-specific.
 *  - DESIGN-GAP: pronouns in sample copy become names.
 */
import { FOCUS_POLICY, REPLY_TIME_PLACEHOLDER } from '../constants/focus-policy';
import { calculateHunterEarnings, effectiveFeePercent } from '../constants/fees';
import { firstName, formatJobAmount, formatJobDay } from '../my-jobs/format';
import type { BountyLifecycleState } from './bounty-lifecycle';
import { sinceDay, type HiredPhase } from './hired-phase';
import { JOB_STEP, stepDetail, stepLine } from './job-steps';
import { formatClock } from './poster-stage-copy';
import { reviewDeadlineSentence } from './review-deadline';
import type { StageAction, StageMoney, StageViewModel, ThreadCardCopy, ThreadCardInput } from './stage-copy-types';
import { SHARED_THREAD_CARD } from './shared-job-copy';

export type HunterActionKey =
  | 'back_to_jobs'
  | 'withdraw'
  | 'tell_done'
  | 'message'
  | 'cant_do'
  | 'send_rating'
  | 'see_wallet'
  | 'find_work'
  | 'remove'
  | 'see_report'
  | 'add_info'
  | 'respond_cancellation';

export type HunterSide = 'offered' | 'doing' | 'did';

export interface HunterStageView extends StageViewModel<HunterActionKey> {
  side: HunterSide;
  show: {
    yourNote: boolean;
    askedFor: boolean;
    lastMessage: boolean;
    /** "The story so far" (lib/utils/job-story-copy.ts), as on the poster's working stages. */
    story: boolean;
    receipt: boolean;
    rating: boolean;
    /** The review deadline line (only when FOCUS_POLICY.reviewWindow is set). */
    deadline: string | null;
    /** The change the poster asked for, quoted (M.3 in the workspace). */
    changeRequested: string | null;
  };
}

export interface HunterStageInput {
  bounty: { amount?: number | null; is_for_honor?: boolean | null; status?: string | null; accepted_by?: string | null };
  lifecycle: Pick<BountyLifecycleState, 'status' | 'headline' | 'explanation' | 'nextStep' | 'tone' | 'waitingOn'> &
    Partial<Pick<BountyLifecycleState, 'paying'>>;
  posterName: string | null;
  /** The viewer's own application. */
  requestStatus?: string | null;
  requestRejectionSource?: string | null;
  submission?: {
    status?: string | null;
    submitted_at?: string | null;
    proof_items?: unknown[] | null;
    poster_feedback?: string | null;
  } | null;
  hasDispute: boolean;
  /**
   * The open request to cancel, when there is one and who asked is known.
   * Absent while the lifecycle still says a request is open: who asked
   * isn't claimed.
   */
  cancellation?: { requesterType: 'poster' | 'hunter' } | null;
  /** True when this hunter opened the dispute, false when the poster did. */
  disputeOpenedByViewer?: boolean | null;
  /** The review window's deadline, already gated on FOCUS_POLICY.reviewWindow. */
  reviewDeadline?: Date | null;
  /** The server has handed the overdue work to a person (completion_submissions.review_escalated_at). */
  reviewEscalated?: boolean;
  /** Server-authoritative fee for a completed release, when known. */
  actualFee?: number | null;
  canRate?: boolean;
  /** The paying stage has lasted past PAYING_SLOW_AFTER_MS (see poster-stage-copy). */
  payingSlow?: boolean;
  /**
   * Hired with no work sent, from this helper's own messages
   * (lib/utils/hired-phase.ts, the same rule the poster's page uses).
   * Absent: H.7 as before.
   */
  hired?: { phase: HiredPhase; silentSince: string | null } | null;
}

/** The money split, always from calculateHunterEarnings. */
export function hunterMoney(amount: number | null | undefined, actualFee?: number | null) {
  const split = calculateHunterEarnings(amount, actualFee);
  return {
    split,
    gross: formatJobAmount(split.gross),
    fee: formatJobAmount(split.fee),
    net: formatJobAmount(split.net),
    percent: `${effectiveFeePercent(split.gross, split.fee)}%`,
  };
}

function action<K extends HunterActionKey>(key: K, label: string, kind: StageAction['kind'], icon?: string): StageAction<K> {
  return icon ? { key, label, kind, icon } : { key, label, kind };
}

function photos(n: number): string {
  return n === 1 ? '1 photo' : `${n} photos`;
}

const NO_BLOCKS: HunterStageView['show'] = {
  yourNote: false,
  askedFor: false,
  lastMessage: false,
  story: false,
  receipt: false,
  rating: false,
  deadline: null,
  changeRequested: null,
};

/**
 * E2E-17. "Lee has until Friday at 3:00 pm to check your work. If Lee doesn't
 * answer by then, a person at Bounty will look at it." The sentence itself is
 * reviewDeadlineSentence's (review-deadline.ts), shared with every other
 * screen that shows this deadline. `escalated`: the server has handed it to
 * a person (completion_submissions.review_escalated_at is set).
 */
export function reviewDeadlineLine(
  posterFirstName: string | null,
  deadline: Date,
  now: Date = new Date(),
  escalated = false
): string {
  return reviewDeadlineSentence({ viewer: 'hunter', otherName: posterFirstName, deadline, escalated, now });
}

export function describeHunterStage(input: HunterStageInput, now: Date = new Date()): HunterStageView {
  const honor = !!input.bounty.is_for_honor;
  const amount = formatJobAmount(input.bounty.amount, honor);
  const m = hunterMoney(input.bounty.amount, input.actualFee);
  const posterFull = input.posterName?.trim() || null;
  const Poster = firstName(posterFull) ?? 'The poster';
  const poster = firstName(posterFull) ?? 'the poster';
  const PosterS = firstName(posterFull) ? `${Poster}'s` : "The poster's";
  /** The same possessive mid-sentence. */
  const posterS = firstName(posterFull) ? `${Poster}'s` : "the poster's";
  const held: StageMoney | null = honor
    ? null
    : { kind: 'held', text: `${PosterS} ${amount} is held by Bounty. You get ${m.net} after ${poster} approves your work.` };
  const base = { secondary: [] as StageAction<HunterActionKey>[], more: [] as StageAction<HunterActionKey>[], moreOpen: false };
  const { lifecycle } = input;

  // X.4 — a dispute pauses everything.
  if (input.hasDispute) {
    const means =
      input.disputeOpenedByViewer === false
        ? `${Poster} reported a problem with the work. A person at Bounty will look at the photos and messages, and may contact you.`
        : input.disputeOpenedByViewer === true
          ? `You reported a problem. A person at Bounty will look at the photos and messages, and may contact ${poster}.`
          : 'A problem was reported with this job. A person at Bounty will look at the photos and messages.';
    return {
      ...base,
      screenId: 'X.4',
      stageKey: 'paused',
      side: 'doing',
      step: 4,
      stage: 'Paused · Bounty is reviewing',
      now: 'Bounty is looking into it.',
      means,
      // Outcome, timing and reply time are undecided (Q-PAY-1, Q-PAY-3,
      // Q-OPS-1, Q-OPS-2) and are left out rather than invented.
      money: honor ? null : { kind: 'held', text: 'Nobody is paid while Bounty looks into it.' },
      after: FOCUS_POLICY.showPlaceholders ? REPLY_TIME_PLACEHOLDER : null,
      primary: action('see_report', 'See the report', 'quiet'),
      secondary: [action('add_info', 'Add information', 'text')],
      show: NO_BLOCKS,
    };
  }

  // A request to cancel is open on work this helper was chosen for. Before
  // this the helper's page fell back to the resolver's words ("A request to
  // cancel this bounty is open") (refactor/single-job-stage).
  const chosen = input.requestStatus === 'accepted' || input.requestStatus == null;
  if (chosen && (input.cancellation || lifecycle.status === 'cancellation_requested')) {
    const by = input.cancellation?.requesterType ?? null;
    return {
      ...base,
      screenId: 'X.3',
      stageKey: 'cancel_requested',
      side: 'doing',
      step: JOB_STEP.working,
      stage: stepDetail(
        JOB_STEP.working,
        by === 'hunter' ? 'You asked to cancel' : by === 'poster' ? `${Poster} asked to cancel` : 'Asked to cancel'
      ),
      now: by === 'hunter' ? 'You asked to cancel.' : by === 'poster' ? `${Poster} asked to cancel.` : 'A request to cancel is open.',
      means:
        by === 'hunter'
          ? `${Poster} will answer your request. Until then the job carries on as it is.`
          : by === 'poster'
            ? `Look at ${posterS} request and answer it.`
            : 'Nothing changes until the request is answered.',
      money: held,
      after: null,
      primary:
        by === 'poster'
          ? action('respond_cancellation', SHARED_THREAD_CARD.cancelRespond, 'primary')
          : action('message', `Message ${poster}`, 'quiet', 'chat-bubble-outline'),
      show: NO_BLOCKS,
    };
  }

  // The poster approved; the job row hasn't read back finished yet.
  if (lifecycle.paying) {
    return {
      ...base,
      screenId: 'H.10',
      stageKey: 'paying',
      side: 'did',
      step: 5,
      stage: stepDetail(JOB_STEP.finished, honor ? 'Approved' : 'Payment on its way'),
      now: input.payingSlow ? "We're confirming the payment." : `${Poster} approved your work.`,
      means: honor
        ? 'It was for honor, so no money moves.'
        : input.payingSlow
          ? `${Poster} approved your work. It's taking a little longer than usual to show here. You don't need to do anything.`
          : `Your ${m.net} is on its way.`,
      money: honor ? null : { kind: 'held', text: `Bounty is releasing ${m.net} to your Bounty wallet.` },
      after: null,
      primary: action('back_to_jobs', 'Back to My Jobs', 'quiet'),
      show: NO_BLOCKS,
    };
  }

  switch (lifecycle.status) {
    case 'applied':
      return {
        ...base,
        more: [action('withdraw', 'Withdraw my offer', 'danger', 'undo')],
        moreOpen: true,
        screenId: 'H.3',
        stageKey: 'choosing',
        side: 'offered',
        step: JOB_STEP.choosing,
        stage: stepLine(JOB_STEP.choosing),
        now: `Your offer is with ${poster}.`,
        means: `${Poster} will look at everyone who offered and choose one person.`,
        money: honor
          ? null
          : {
              kind: 'none',
              text: `Nothing is held yet. If ${poster} chooses you, ${posterS} ${amount} is held by Bounty before you start.`,
            },
        after: `If ${poster} chooses you, you start the work.`,
        primary: action('back_to_jobs', 'Back to My Jobs', 'quiet'),
        show: { ...NO_BLOCKS, yourNote: true },
      };

    case 'rejected': {
      // This helper asked to cancel and the poster reopened the job for
      // others. Checked first: the job may already have a new helper.
      if (input.requestRejectionSource === 'system_hunter_cancelled') {
        return {
          ...base,
          screenId: 'X.1',
          stageKey: 'not_chosen',
          side: 'offered',
          step: JOB_STEP.choosing,
          stage: 'Not going ahead',
          now: 'You left this job.',
          means: `${Poster} accepted your cancellation and reopened it for other hunters.`,
          money: { kind: 'none', text: 'Nothing was charged to you.' },
          after: null,
          primary: action('find_work', 'Find more work', 'primary'),
          secondary: [action('remove', 'Remove from my list', 'text')],
          show: NO_BLOCKS,
        };
      }
      // Someone else was hired: the job names its helper, or has moved past
      // choosing. A hire closes the other offers as 'system_bounty_closed',
      // the same source as a cancel, so the source alone can't tell them apart.
      // An offer that had already timed out closed for that reason, not this.
      const timedOut = input.requestRejectionSource === 'system_expiry' || input.requestRejectionSource === 'system_poster_absent';
      const someoneElseChosen =
        !timedOut &&
        (!!input.bounty.accepted_by || input.bounty.status === 'in_progress' || input.bounty.status === 'completed');
      if (someoneElseChosen) {
        return {
          ...base,
          screenId: 'X.1',
          stageKey: 'not_chosen',
          side: 'offered',
          step: JOB_STEP.choosing,
          stage: 'Not going ahead',
          now: `${Poster} chose someone else.`,
          means: 'Your offer is closed.',
          // Verified: offering never charges a helper. The only charge at a
          // hire is the poster's card (accept-bounty-request, posterId).
          money: { kind: 'none', text: 'Nothing was charged to you.' },
          after: null,
          primary: action('find_work', 'Find more work', 'primary'),
          secondary: [action('remove', 'Remove from my list', 'text')],
          show: NO_BLOCKS,
        };
      }
      // The poster cancelled the job while the offer was open (the same words
      // as the cancel notice, fn_reject_pending_requests_on_bounty_close).
      if (!timedOut && input.bounty.status === 'cancelled') {
        return {
          ...base,
          screenId: 'X.1',
          stageKey: 'not_chosen',
          side: 'offered',
          step: JOB_STEP.choosing,
          stage: 'Not going ahead',
          now: `${Poster} cancelled this job.`,
          means: 'Your offer is closed.',
          money: { kind: 'none', text: 'Nothing was charged to you.' },
          after: null,
          primary: action('find_work', 'Find more work', 'primary'),
          secondary: [action('remove', 'Remove from my list', 'text')],
          show: NO_BLOCKS,
        };
      }
      // Closed by itself (no answer in time, the job closed) or the poster said
      // no. "Chose someone else" is only ever said when someone was chosen
      // (above); the resolver's "Application closed" isn't plain words.
      const systemClosed = typeof input.requestRejectionSource === 'string' && input.requestRejectionSource.startsWith('system_');
      return {
        ...base,
        screenId: 'X.1',
        stageKey: 'not_chosen',
        side: 'offered',
        step: JOB_STEP.choosing,
        stage: 'Not going ahead',
        now: timedOut ? 'Your offer closed.' : systemClosed ? 'This job closed.' : `${Poster} didn't go ahead with your offer.`,
        means: timedOut
          ? `${Poster} didn't answer in time, so it closed by itself.`
          : systemClosed
            ? 'Your offer is closed.'
            : "Thanks for offering. This job isn't taking offers any more.",
        money: { kind: 'none', text: 'Nothing was held, so nothing changes in your wallet.' },
        after: null,
        primary: action('find_work', 'Find more work', 'primary'),
        secondary: [action('remove', 'Remove from my list', 'text')],
        show: NO_BLOCKS,
      };
    }

    case 'submitted_for_review': {
      const n = (input.submission?.proof_items ?? []).filter((p) => (p as { type?: string } | null)?.type === 'image').length;
      const day = formatJobDay(input.submission?.submitted_at, now);
      const time = formatClock(input.submission?.submitted_at);
      const when = day ? ` ${day === 'today' || day === 'yesterday' ? day : `on ${day}`}${time ? ` at ${time}` : ''}` : '';
      return {
        ...base,
        screenId: 'H.9',
        stageKey: 'reviewing',
        side: 'doing',
        step: 4,
        stage: stepLine(JOB_STEP.reviewing),
        now: `${Poster} is checking your work.`,
        means: `You sent a note${n > 0 ? ` and ${photos(n)}` : ''}${when}. ${Poster} will approve it or ask for a change.`,
        money: honor
          ? null
          : { kind: 'held', text: `Not paid yet. ${PosterS} ${amount} is still held by Bounty. You get ${m.net} when ${poster} approves.` },
        // Verified: trg_completion_review_notification notifies on both outcomes.
        after: "You'll get a notification either way.",
        primary: action('message', `Message ${poster}`, 'quiet', 'chat-bubble-outline'),
        show: {
          ...NO_BLOCKS,
          deadline: input.reviewDeadline
            ? reviewDeadlineLine(firstName(posterFull), input.reviewDeadline, now, !!input.reviewEscalated)
            : null,
        },
      };
    }

    case 'in_progress': {
      if (input.submission?.status === 'revision_requested') {
        const feedback = input.submission.poster_feedback?.trim() || null;
        return {
          ...base,
          more: [action('cant_do', "I can't do this job any more", 'danger', 'event-busy')],
          screenId: 'M.3',
          stageKey: 'change_requested',
          side: 'doing',
          step: 3,
          stage: stepLine(JOB_STEP.working, 'doing'),
          now: `${Poster} asked for a change.`,
          means: 'Make the change, then send the work again.',
          money: honor ? null : { kind: 'held', text: `${amount} is still held. Nothing is paid until ${poster} approves.` },
          after: null,
          primary: action('tell_done', 'Send updated work', 'primary'),
          secondary: [action('message', `Message ${poster}`, 'secondary', 'chat-bubble-outline')],
          show: { ...NO_BLOCKS, changeRequested: feedback, askedFor: true, story: true },
        };
      }
      // The poster hasn't heard from this helper for the silence threshold.
      if (input.hired?.phase === 'silent') {
        const day = sinceDay(input.hired.silentSince, now);
        return {
          ...base,
          more: [action('cant_do', "I can't do this job any more", 'danger', 'event-busy')],
          screenId: 'H.7',
          stageKey: 'silent',
          side: 'doing',
          step: 3,
          stage: stepDetail(JOB_STEP.working, `${Poster} is waiting to hear from you`),
          now: day ? `${Poster} hasn't heard from you since ${day}.` : `${Poster} hasn't heard from you.`,
          means: `Send ${poster} a message to say how the job is going.`,
          money: held,
          after: `When it's done, take a photo or two and tell ${poster} it's done.`,
          primary: action('message', `Message ${poster}`, 'primary', 'chat-bubble-outline'),
          secondary: [action('tell_done', `Tell ${poster} it's done`, 'secondary')],
          show: { ...NO_BLOCKS, askedFor: true, lastMessage: true, story: true },
        };
      }
      // Just chosen, nothing said yet: the next step is agreeing a time.
      if (input.hired?.phase === 'hired') {
        return {
          ...base,
          more: [action('cant_do', "I can't do this job any more", 'danger', 'event-busy')],
          screenId: 'H.7',
          stageKey: 'hired',
          side: 'doing',
          step: 3,
          stage: stepDetail(JOB_STEP.working, 'Hired'),
          now: firstName(posterFull) ? `${Poster} chose you for this job.` : 'You were chosen for this job.',
          means: `Message ${poster} to agree a day and time.`,
          money: held,
          after: `When it's done, take a photo or two and tell ${poster} it's done.`,
          primary: action('message', `Message ${poster}`, 'primary', 'chat-bubble-outline'),
          secondary: [action('tell_done', `Tell ${poster} it's done`, 'secondary')],
          show: { ...NO_BLOCKS, askedFor: true, story: true },
        };
      }
      return {
        ...base,
        more: [action('cant_do', "I can't do this job any more", 'danger', 'event-busy')],
        screenId: 'H.7',
        stageKey: 'working',
        side: 'doing',
        step: 3,
        stage: stepLine(JOB_STEP.working, 'doing'),
        now: firstName(posterFull) ? `You're doing ${posterS} job.` : "You're doing this job.",
        means: `When it's done, take a photo or two and tell ${poster} it's done.`,
        money: held,
        after: `${Poster} checks the work and approves it.`,
        primary: action('tell_done', `Tell ${poster} it's done`, 'primary'),
        secondary: [action('message', `Message ${poster}`, 'secondary', 'chat-bubble-outline')],
        show: { ...NO_BLOCKS, askedFor: true, lastMessage: true, story: true },
      };
    }

    case 'completed': {
      if (lifecycle.tone === 'progress') {
        // Approved; the release is still settling.
        return {
          ...base,
          screenId: 'H.10',
          stageKey: 'releasing',
          side: 'did',
          step: 5,
          stage: stepLine(JOB_STEP.finished),
          now: `${Poster} approved your work.`,
          means: lifecycle.explanation,
          money: honor ? null : { kind: 'held', text: `Bounty is releasing ${m.net} to your Bounty wallet.` },
          after: null,
          primary: action('see_wallet', 'See my wallet', 'quiet'),
          show: NO_BLOCKS,
        };
      }
      const canRate = input.canRate !== false;
      return {
        ...base,
        screenId: 'H.10',
        stageKey: 'finished',
        side: 'did',
        step: 5,
        stage: stepLine(JOB_STEP.finished),
        now: honor ? `${Poster} approved your work.` : `${Poster} approved. You earned ${m.net}.`,
        means: honor
          ? `${Poster} said the job is done. It was for honor, so no money moved.`
          : `${Poster} said the job is done, and Bounty released the payment to you.`,
        money: honor
          ? null
          : { kind: 'released', text: `${m.net} is in your Bounty wallet. Wallet shows when you can move it to your bank.` },
        after: null,
        // DESIGN-GAP: the optional "How was {Poster}?" rating is RateCounterpartyCard,
        // which carries its own stars and Send button (it decides whether
        // this hunter can still rate), so the pinned step is the wallet.
        primary: honor ? action('find_work', 'Find more work', 'primary') : action('see_wallet', 'See my wallet', 'quiet'),
        show: { ...NO_BLOCKS, receipt: !honor, rating: canRate },
      };
    }

    default:
      // Open without a pending offer, deadline passed, cancelled, removed:
      // the resolver's own words.
      return {
        ...base,
        screenId: 'past',
        stageKey: lifecycle.status === 'deadline_passed' ? 'deadline_passed' : 'closed',
        side: input.requestStatus === 'accepted' ? 'doing' : 'offered',
        step: input.requestStatus === 'accepted' ? JOB_STEP.working : JOB_STEP.posted,
        stage: lifecycle.headline,
        now: `${lifecycle.headline}.`,
        means: lifecycle.explanation,
        money: null,
        after: lifecycle.nextStep || null,
        primary:
          lifecycle.status === 'deadline_passed' && input.requestStatus === 'accepted'
            ? action('message', `Message ${poster}`, 'quiet', 'chat-bubble-outline')
            : action('find_work', 'Find more work', 'primary'),
        show: NO_BLOCKS,
      };
  }
}

/** The receipt on H.10: "{Poster} paid $X · Bounty's fee (N%) −$F · You get $Y" (the fee's name before hire too). */
export function hunterReceiptRows(posterName: string | null, amount: number | null | undefined, actualFee?: number | null) {
  const m = hunterMoney(amount, actualFee);
  const Poster = firstName(posterName) ?? 'The poster';
  return [
    { label: `${Poster} paid`, value: m.gross },
    { label: `Bounty's fee (${m.percent})`, value: `−${NO_BREAK}${m.fee}` },
    { label: 'You get', value: m.net, strong: true },
  ];
}

/** The header line: "$80 · Posted by Jordan K.". */
export function hunterHeaderMeta(amount: number | null | undefined, isForHonor: boolean | null | undefined, posterName: string | null): string {
  const a = formatJobAmount(amount, isForHonor);
  return posterName?.trim() ? `${a} · Posted by ${posterName.trim()}` : a;
}

// ── H.1 / H.2 / X.2 — the public job page and the offer sheet ────────────

/**
 * U+2060 WORD JOINER: keeps "−" on the same line as "$1.75". At 200% text the
 * fee value wrapped between them (staging, offer sheet at 195px).
 */
export const NO_BREAK = '\u2060';

/** Always to the cent ("$35.00"), so the three take-home rows line up. */
export function formatCents(dollars: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number.isFinite(dollars) ? dollars : 0);
}

export interface TakeHome {
  /** "Pays $35.00 / Bounty's fee (8%) −$2.80 / You get $32.20". */
  rows: { label: string; value: string; strong?: boolean }[];
  /** How the money reaches the helper; null where the release path isn't the wallet. */
  howPaid: string | null;
}

/**
 * "We'll tell you either way, as soon as Lee decides." on the offer screens,
 * paid or honor. Null until FOCUS_POLICY.othersToldOnHire: the people not
 * chosen aren't told yet, so the promise would be false (prompt 7).
 */
export function offerToldEitherWay(posterName: string | null): string | null {
  if (!FOCUS_POLICY.othersToldOnHire) return null;
  return `We'll tell you either way, as soon as ${firstName(posterName) ?? 'the poster'} decides.`;
}

/**
 * What a helper takes home, shown before they offer (job detail, offer sheet).
 * The split is calculateHunterEarnings', which rounds exactly as the server's
 * release does (supabase/functions/_shared/platform-fee.ts). Null for honor
 * jobs and jobs with no amount.
 *
 * `releasesToWallet` (releasesToBountyWallet in payment-architecture.ts) gates
 * the wallet sentence: it is only true of the v1 release, which credits the
 * Bounty wallet. The 1–3 business days is the standard withdrawal's own
 * estimate (withdraw-with-bank-screen / withdraw-method-select).
 */
export function describeTakeHome(args: {
  amount: number | null | undefined;
  isForHonor?: boolean | null;
  posterName: string | null;
  releasesToWallet: boolean;
}): TakeHome | null {
  if (args.isForHonor) return null;
  const split = calculateHunterEarnings(args.amount);
  if (split.gross <= 0) return null;
  const poster = firstName(args.posterName) ?? 'the poster';
  const net = formatCents(split.net);
  return {
    rows: [
      { label: 'Pays', value: formatCents(split.gross) },
      { label: `Bounty's fee (${effectiveFeePercent(split.gross, split.fee)}%)`, value: `−${NO_BREAK}${formatCents(split.fee)}` },
      { label: 'You get', value: net, strong: true },
    ],
    // DESIGN-GAP: the brief's "once you've set up payouts" uses a word the
    // plain-language standard rules out; "added your bank" says the same step.
    howPaid: args.releasesToWallet
      ? `When ${poster} says the job is done, ${net} goes to your Bounty wallet. You can move it to your bank (1–3 business days) once you've added your bank.`
      : null,
  };
}

/** The feed card's "You get $28.50", or null for honor and unpriced jobs. */
export function feedTakeHome(amount: number | null | undefined, isForHonor?: boolean | null): string | null {
  if (isForHonor) return null;
  const split = calculateHunterEarnings(amount);
  return split.gross > 0 ? `You get ${formatCents(split.net)}` : null;
}

export function describeOfferSheet(args: {
  title: string | null | undefined;
  posterName: string | null;
  amount: number | null | undefined;
  isForHonor?: boolean | null;
  /** releasesToBountyWallet(job). */
  releasesToWallet?: boolean;
}) {
  const Poster = firstName(args.posterName) ?? 'The poster';
  const poster = firstName(args.posterName) ?? 'the poster';
  const POSTER = poster.toUpperCase();
  const m = hunterMoney(args.amount);
  const title = args.title?.trim();
  const honor = !!args.isForHonor;
  const PosterS = firstName(args.posterName) ? `${Poster}'s` : "The poster's";
  return {
    // DESIGN-GAP: the handoff's "Offer to mount Jordan's TV" needs a verb phrase
    // the app doesn't have; the job's own title stands in.
    title: title ? `Offer to do “${title}”` : 'Offer to do this job',
    takeHome: describeTakeHome({
      amount: args.amount,
      isForHonor: honor,
      posterName: args.posterName,
      releasesToWallet: !!args.releasesToWallet,
    }),
    toldEitherWay: offerToldEitherWay(args.posterName),
    label: `IF ${POSTER} CHOOSES YOU`,
    // The take-home rows above say what they get; the list says what happens.
    items: honor
      ? [{ icon: 'undo', title: 'You can withdraw', detail: `Until ${poster} chooses.` }]
      : [
          { icon: 'lock', title: `${PosterS} ${m.gross} is held by Bounty`, detail: 'Before you start.' },
          { icon: 'undo', title: 'You can withdraw', detail: `Until ${poster} chooses.` },
        ],
    /** The offer sheet's own shorter "don't start yet" notice. */
    notice: "Don't start until you're chosen.",
    field: 'Why you? (optional)',
    send: 'Send offer',
    cancel: 'Cancel',
  };
}

/**
 * H.1's facts rows. Distance only when known; "Online" for online jobs. The
 * money for a paid job is describeTakeHome's, rendered above these rows.
 */
export function describeJobFacts(args: {
  posterName: string | null;
  amount: number | null | undefined;
  isForHonor?: boolean | null;
  online?: boolean;
  distanceText?: string | null;
  dueText?: string | null;
}) {
  const rows: { icon: string; label: string; value: string }[] = [];
  if (args.isForHonor) {
    rows.push({ icon: 'favorite', label: 'Reward', value: 'For honor' });
  }
  if (args.online) rows.push({ icon: 'computer', label: 'Where', value: 'Online' });
  else if (args.distanceText) rows.push({ icon: 'place', label: 'Where', value: args.distanceText });
  if (args.dueText) rows.push({ icon: 'event', label: 'When', value: args.dueText });
  return rows;
}

// ── The job chat, helper side (/tabs/bounty-thread/[bountyId]?role=hunter) ──
// The helper's words in the chat with a poster, matching the helper's job
// pages above and My Jobs. Strings both sides see come from shared-job-copy.ts.

export const HUNTER_THREAD_COPY = {
  /** The chip and the header button: both open the helper's job page. */
  seeJob: 'See the job',
  lockedComposer: (poster: string) => `You can message ${poster} once they message you or choose you.`,
  messageButton: (poster: string) => `Message ${poster}`,
  withdrawButton: 'Withdraw my offer',
  withdrawTitle: 'Withdraw your offer?',
  withdrawBody: (poster: string) => `${poster} won't see your offer any more.`,
  withdrawConfirm: 'Withdraw',
  withdrawFailed: "Couldn't withdraw your offer",
  removeButton: 'Remove from my list',
  removeTitle: 'Remove from your list?',
  removeBody: "This job comes off your list. You can't undo this.",
  removeConfirm: 'Remove',
  removeFailed: "Couldn't remove it",
  tryAgain: 'Please try again.',
  cancelPending: 'Cancellation pending',
  requestCancel: 'Request cancellation',
  waitingOnReply: (poster: string) => `Waiting on ${poster} to respond to your request.`,
  reportOpenTitle: 'A problem report is open',
  reportOpenBody: "Bounty is looking into this job, so it's settled there.",
  cancelNotYetTitle: 'Not available yet',
  cancelNotYetBody: "You can ask to cancel once you've been chosen and the job has started.",
  cardEyebrow: (poster: string) => `${poster}'s job`,
  hiredNote: (poster: string) => `When the job is done, tell ${poster} it's done and send a photo or two.`,
} as const;

/** The poster as the helper's chat names them: their public name, or "the poster". */
export function hunterThreadPoster(otherName: string | null): { name: string; Name: string } {
  const name = otherName?.trim() || null;
  return { name: name ?? 'the poster', Name: name ?? 'The poster' };
}

/**
 * The helper's words for one timeline card. Labels and anything else both
 * sides see are shared-job-copy.ts's.
 */
export function hunterThreadCard(input: ThreadCardInput): ThreadCardCopy {
  const S = SHARED_THREAD_CARD;
  const { name, Name } = hunterThreadPoster(input.otherName);
  switch (input.kind) {
    case 'posted':
      return { label: S.postedLabel, title: input.title };
    case 'applied':
      return { label: S.offerLabel, title: 'You offered to help', ...(input.live ? { subtitle: `Waiting for ${name} to choose` } : {}) };
    case 'application_declined':
      return {
        label: S.offerLabel,
        title: input.meta?.hiredSomeoneElse
          ? `${Name} chose someone else`
          : input.meta?.systemClosed
            ? S.offerClosed
            : `${Name} didn't go ahead with your offer`,
      };
    case 'hired':
      // No money line: the strip above says what Bounty holds, from the job's state.
      return {
        label: S.hiredLabel,
        title: `${Name} chose you`,
        ...(input.action === 'submit_work' ? { cta: `Tell ${name} it's done` } : {}),
      };
    case 'work_submitted':
      return {
        label: Number(input.meta?.revisionCount ?? 0) > 0 ? S.resubmittedLabel : '',
        title: "You said it's done",
        ...(input.live ? { subtitle: `Waiting for ${name} to check it` } : {}),
      };
    case 'revision_requested':
      return {
        label: '',
        title: `${Name} asked for changes`,
        ...(input.action === 'resubmit_work' ? { cta: 'Send updated work' } : {}),
      };
    case 'paid': {
      if (input.isForHonor) return { label: S.honorLabel, title: S.honorTitle };
      const released = input.paymentState === 'released';
      const net = formatJobAmount(calculateHunterEarnings(input.amount).net);
      return {
        label: released ? S.releasedLabel : S.payingLabel,
        title: formatJobAmount(input.amount),
        // Released only once the server says so, as on the helper's payout page.
        subtitle: released ? `${net} released to your wallet` : `${Name} approved the work. We're confirming the payment.`,
        ...(input.action === 'view_payout' ? { cta: 'See the payment' } : {}),
      };
    }
    case 'cancellation_requested':
      return {
        label: S.cancelLabel,
        title: input.mine ? 'You asked to cancel' : `${Name} asked to cancel`,
        ...(input.live && input.mine ? { subtitle: `Waiting on ${name}` } : {}),
        ...(input.action === 'respond_cancellation'
          ? { cta: S.cancelRespond }
          : input.action === 'view_cancellation'
            ? { cta: S.cancelViewRequest }
            : {}),
      };
    case 'cancellation_resolved':
      return input.meta?.outcome === 'accepted'
        ? { label: S.cancelLabel, title: S.cancelApprovedTitle }
        : { label: S.cancelLabel, title: S.cancelDeclinedTitle, subtitle: S.cancelDeclinedSubtitle };
    case 'dispute_opened':
      return {
        label: S.disputeLabel,
        title: input.mine ? S.disputeMine : S.disputeTheirs(Name),
        subtitle: input.live ? S.disputeLive : S.disputeClosed,
        cta: S.disputeCta,
      };
    default:
      return { label: S.update, title: S.update };
  }
}
