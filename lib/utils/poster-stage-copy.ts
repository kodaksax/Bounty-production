/**
 * What the poster's job workspace (/postings/[bountyId]) shows at each stage,
 * in the Focus-first handoff's words (docs/design/focus-first-poster/, screen
 * ids A–J.4). Pure: the screen resolves the lifecycle and reads the records;
 * this turns them into the four questions, the money line and the one next
 * step, so every stage is unit-tested without React
 * (__tests__/unit/utils/poster-stage-copy.test.ts).
 *
 * Copy is the handoff's, with live names, amounts, counts and days put in.
 * Two systematic substitutions, both recorded as design gaps in the PR:
 *  - DESIGN-GAP: the handoff's sample copy says "she/her" for Ada; the app has no pronoun
 *    data, so the person's name is used instead;
 *  - DESIGN-GAP: job-specific nouns in the samples ("check the garage") become
 *    "the work".
 *
 * Money vocabulary: "held" while Bounty holds the poster's money, "released"
 * once it goes to the helper's Bounty balance. Nothing here says the helper
 * was paid to a bank, and nothing says money is held unless it is.
 */
import { FOCUS_POLICY, J2_MONEY_PLACEHOLDER, NUDGE_AFTER_HOURS, REPLY_TIME_PLACEHOLDER } from '../constants/focus-policy';
import { firstName, formatJobAmount, formatJobDay } from '../my-jobs/format';
import { othersClosedLine, sinceDay, type HiredPhase } from './hired-phase';
import type { BountyLifecycleState } from './bounty-lifecycle';
import { JOB_STEP, stepDetail, stepLine } from './job-steps';
import { describeIdLine } from './id-check-copy';
import { DEFAULT_REQUEST_EXPIRY_HOURS, formatExpiryWindow } from './request-expiry';
import { getReviewDeadline, reviewDeadlineSentence } from './review-deadline';
import type { StageAction, StageMoney, StageViewModel, ThreadCardCopy, ThreadCardInput } from './stage-copy-types';
import { SHARED_THREAD_CARD, cancellationReasonText } from './shared-job-copy';
import { MIN_RATING_SAMPLE } from './trust-summary';

export type PosterActionKey =
  | 'done'
  | 'add_details'
  | 'keep_waiting'
  | 'see_people'
  | 'message'
  | 'report_no_reply'
  | 'review_work'
  | 'send_rating'
  | 'skip_rating'
  | 'respond_cancellation'
  | 'see_report'
  | 'back_to_jobs'
  | 'change_time'
  | 'repost'
  | 'repost_this';

/** Whether a still-open, unhired job has charged the poster (the server's answer). */
export type OpenJobCharge = 'held' | 'not_charged' | 'checking' | 'unknown';

export interface PosterStageInput {
  bounty: {
    status?: string | null;
    amount?: number | null;
    is_for_honor?: boolean | null;
    accepted_by?: string | null;
    created_at?: string | null;
    completed_at?: string | null;
    updated_at?: string | null;
    funding_mode?: string | null;
  };
  lifecycle: Pick<BountyLifecycleState, 'status' | 'headline' | 'explanation' | 'nextStep' | 'tone'> & Partial<Pick<BountyLifecycleState, 'paying'>>;
  /** The hired helper's display name, when there is one. */
  helperName: string | null;
  /** Pending offers. */
  applicantCount: number;
  submission?: {
    status?: string | null;
    proof_items?: unknown[] | null;
    submitted_at?: string | null;
    /** Set by fn_process_completion_review_window when a person at Bounty takes it over. */
    review_escalated_at?: string | null;
  } | null;
  hasDispute: boolean;
  /** True when this poster opened the dispute, false when the helper did, null when unknown. */
  disputeOpenedByViewer?: boolean | null;
  /** The pending cancellation request, when there is one. */
  cancellation?: {
    requesterType: 'poster' | 'hunter';
    reason?: string | null;
    refundAmount?: number | null;
    refundPercentage?: number | null;
  } | null;
  /** Only for an open, unhired job; null otherwise. */
  openJobCharge: OpenJobCharge | null;
  /**
   * Hired with no work sent: which moment it is (lib/utils/hired-phase.ts),
   * when the helper was chosen, when the silence started, and who else's
   * offers closed. Absent until those reads are in; then G is shown as before.
   */
  hired?: {
    phase: HiredPhase;
    hiredAt: string | null;
    silentSince: string | null;
    othersClosed?: readonly string[];
  } | null;
  /**
   * When the helper was chosen, if known, for a hired job whose `hired` reads
   * aren't in yet (jobStage then says "hired", never "working").
   */
  hiredAt?: string | null;
  /** A payment to hire this person is still confirming (E.3). */
  paymentConfirmingFor?: string | null;
  /** The poster arrived straight from publishing it. */
  justPosted?: boolean;
  /** The live offer-expiry window (hooks/useRequestExpiryPolicy). */
  expiryHours?: number | null;
  /** False once the poster has already rated this helper (or can't). */
  canRate?: boolean;
  /**
   * The paying stage has lasted longer than PAYING_SLOW_AFTER_MS without the
   * job reading back as finished: say we're confirming, never an error.
   */
  payingSlow?: boolean;
  now?: Date;
}

export interface PosterStageView extends StageViewModel<PosterActionKey> {
  show: {
    peopleStrip: boolean;
    /** "Offers close after 3 days if you don't answer." */
    offersCloseNote: string | null;
    lastMessage: boolean;
    story: boolean;
    proofPhotos: boolean;
    rating: boolean;
    /** The charge read failed: offer to check again. */
    checkPaymentAgain: boolean;
    /** The hired helper's ID line (id-check-copy.ts), on the hired stage. */
    helperIdLine: boolean;
    /** When the review window closes (E2E-17); only when FOCUS_POLICY.reviewWindow is set. */
    deadline: string | null;
  };
}

// ── Shared wording ───────────────────────────────────────────────────────

/** What an expired job with no offers needs. The website words it for the app, which has the editor. */
export const CHANGE_TIME_HINT = 'Change the time to put it back, or take it down.';

export const POSTER_UNPAID = "You haven't paid anything yet. You only pay when you choose someone.";

export function posterHeldLine(amount: string): string {
  return `Your ${amount} is with Bounty. Nobody is paid until you approve.`;
}

function capitalize(s: string): string {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/** "today", "yesterday", "on Saturday", "on Mar 4" — for "Released to Ada …". */
export function onDay(iso: string | null | undefined, now: Date = new Date()): string | null {
  const day = formatJobDay(iso, now);
  if (!day) return null;
  return day === 'today' || day === 'yesterday' ? day : `on ${day}`;
}

/** "6:40 pm" in the phone's own time. */
export function formatClock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const h = d.getHours();
  const m = String(d.getMinutes()).padStart(2, '0');
  return `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? 'am' : 'pm'}`;
}

/**
 * E2E-17. "You have until Friday at 3:00 pm to check Ray's work. If you don't
 * answer by then, a person at Bounty will look at it." The sentence itself is
 * reviewDeadlineSentence's (review-deadline.ts), shared with every other
 * screen that shows this deadline. `escalated`: the server has handed it to
 * a person (completion_submissions.review_escalated_at is set).
 */
export function posterReviewDeadlineLine(
  helperFirstName: string | null,
  deadline: Date,
  now: Date = new Date(),
  escalated = false
): string {
  return reviewDeadlineSentence({ viewer: 'poster', otherName: helperFirstName, deadline, escalated, now });
}

function imageCount(proofItems: unknown[] | null | undefined): number {
  return (proofItems ?? []).filter((p) => (p as { type?: string } | null)?.type === 'image').length;
}

function photos(n: number): string {
  return n === 1 ? '1 photo' : `${n} photos`;
}

function hoursSince(iso: string | null | undefined, now: Date): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : Math.max(0, (now.getTime() - t) / 3_600_000);
}

const POSTER_MORE: StageAction<PosterActionKey>[] = [];

function action<K extends PosterActionKey>(key: K, label: string, kind: StageAction['kind'], icon?: string): StageAction<K> {
  return icon ? { key, label, kind, icon } : { key, label, kind };
}

/** The money line for an open job nobody has been chosen for, by what the server said. */
function openJobMoney(input: PosterStageInput, amount: string): { money: StageMoney | null; checkAgain: boolean } {
  if (input.bounty.is_for_honor) return { money: null, checkAgain: false };
  switch (input.openJobCharge) {
    case 'not_charged':
      return { money: { kind: 'none', text: POSTER_UNPAID }, checkAgain: false };
    case 'held':
      return { money: { kind: 'held', text: posterHeldLine(amount) }, checkAgain: false };
    case 'checking':
      return { money: { kind: 'none', text: 'Checking your payment…' }, checkAgain: false };
    case 'unknown':
      return {
        money: { kind: 'warn', text: "We couldn't check your payment just now. Tap Check again, or pull down to refresh." },
        checkAgain: true,
      };
    default:
      // Not read (My Jobs, the chat): the job's funding mode says it. An
      // unknown mode claims neither, so it can never deny a real payment.
      return {
        money:
          input.bounty.funding_mode === 'at_post'
            ? { kind: 'held', text: posterHeldLine(amount) }
            : input.bounty.funding_mode === 'at_accept'
              ? { kind: 'none', text: POSTER_UNPAID }
              : null,
        checkAgain: false,
      };
  }
}

/**
 * Whether the people not chosen on this hire were told (#1036 review): only
 * with the notice on, and only for hires at or after it started
 * (FOCUS_POLICY.othersToldSince). An unknown hire time never claims it.
 */
export function othersWereTold(hiredAt: string | null | undefined): boolean {
  if (!FOCUS_POLICY.othersToldOnHire || !FOCUS_POLICY.othersToldSince || !hiredAt) return false;
  const hired = Date.parse(hiredAt);
  const since = Date.parse(FOCUS_POLICY.othersToldSince);
  return Number.isFinite(hired) && Number.isFinite(since) && hired >= since;
}

const NO_BLOCKS: PosterStageView['show'] = {
  peopleStrip: false,
  offersCloseNote: null,
  lastMessage: false,
  story: false,
  proofPhotos: false,
  rating: false,
  checkPaymentAgain: false,
  helperIdLine: false,
  deadline: null,
};

/** The deadline line for a pending submission, or null while the window is unset. */
function reviewDeadlineFor(input: PosterStageInput, helperFirstName: string | null, now: Date): string | null {
  if (FOCUS_POLICY.reviewWindow === null) return null;
  if (input.submission?.status && input.submission.status !== 'pending') return null;
  const deadline = getReviewDeadline(input.submission?.submitted_at);
  return deadline
    ? posterReviewDeadlineLine(helperFirstName, deadline, now, !!input.submission?.review_escalated_at)
    : null;
}

/**
 * The poster workspace for one job. Order matters: a dispute or a helper's
 * cancellation request freezes the normal flow, exactly as in
 * resolveBountyLifecycle.
 */
export function describePosterStage(input: PosterStageInput): PosterStageView {
  const now = input.now ?? new Date();
  const { bounty, lifecycle } = input;
  const honor = !!bounty.is_for_honor;
  const amount = formatJobAmount(bounty.amount, honor);
  const helperFull = input.helperName?.trim() || null;
  const helper = firstName(helperFull) ?? 'your helper';
  // A real name is never re-cased (usernames like "ana_hunts" stay as they are);
  // only the fallback is capitalised at the start of a sentence.
  const Helper = helperFull ? helper : capitalize(helper);
  const held: StageMoney | null = honor ? null : { kind: 'held', text: posterHeldLine(amount) };
  const base = { secondary: [] as StageAction<PosterActionKey>[], more: POSTER_MORE, moreOpen: false };

  // J.2 — a dispute pauses everything.
  if (input.hasDispute) {
    const placeholders = FOCUS_POLICY.showPlaceholders;
    const means =
      input.disputeOpenedByViewer === true
        ? `You reported a problem. A person at Bounty is reviewing it and may contact ${helper}.`
        : input.disputeOpenedByViewer === false
          ? `${Helper} reported a problem. A person at Bounty is reviewing it and may contact you.`
          : 'A problem was reported with this job. A person at Bounty is reviewing it.';
    return {
      ...base,
      screenId: 'J.2',
      stageKey: 'paused',
      step: 4,
      stage: 'Paused · Bounty is reviewing',
      now: 'Bounty is looking into it.',
      means,
      money: honor
        ? null
        : placeholders
          ? { kind: 'ph', text: `Nobody is paid while Bounty looks into it. ${J2_MONEY_PLACEHOLDER}` }
          : { kind: 'held', text: 'Nobody is paid while Bounty looks into it.' },
      after: placeholders ? REPLY_TIME_PLACEHOLDER : null,
      primary: action('see_report', 'See your report', 'quiet'),
      show: NO_BLOCKS,
    };
  }

  // J.3 — the helper asked to cancel; only they can (the poster's way out is Help).
  if (input.cancellation && input.cancellation.requesterType === 'hunter') {
    const refund =
      typeof input.cancellation.refundAmount === 'number' && Number.isFinite(input.cancellation.refundAmount)
        ? input.cancellation.refundAmount
        : null;
    const full = refund !== null && Number(bounty.amount) > 0 && refund >= Number(bounty.amount);
    const refundText = refund === null ? null : full ? `all ${amount}` : formatJobAmount(refund);
    const reason = cancellationReasonText(input.cancellation.reason);
    const offer = refundText
      ? `${Helper} offers to return ${refundText} to your Bounty balance. If you accept, the job ends.`
      : 'If you accept, the job ends.';
    return {
      ...base,
      screenId: 'J.3',
      stageKey: 'cancel_requested',
      step: JOB_STEP.working,
      stage: stepDetail(JOB_STEP.working, `${Helper} asked to cancel`),
      now: `${Helper} asked to cancel.`,
      means: reason ? `“${reason}” ${offer}` : offer,
      money:
        honor || refund === null
          ? held
          : { kind: 'held', text: `If you accept: ${formatJobAmount(refund)} back to your Bounty balance.` },
      after: 'You can post the job again.',
      primary: action('respond_cancellation', `Respond to ${helper}'s request`, 'primary'),
      show: NO_BLOCKS,
    };
  }

  // J.3b — the poster asked to cancel, or a request is open and who asked
  // isn't known. Before this the page said "working" while My Jobs said
  // "Cancellation requested" (refactor/single-job-stage).
  if (input.cancellation?.requesterType === 'poster' || (!input.cancellation && lifecycle.status === 'cancellation_requested')) {
    const mine = input.cancellation?.requesterType === 'poster';
    return {
      ...base,
      screenId: 'J.3',
      stageKey: 'cancel_requested',
      step: JOB_STEP.working,
      stage: stepDetail(JOB_STEP.working, mine ? 'You asked to cancel' : 'Asked to cancel'),
      now: mine ? 'You asked to cancel.' : 'A request to cancel is open.',
      means: mine
        ? `${Helper} will answer your request. Until then the job carries on as it is.`
        : 'Nothing changes until the request is answered.',
      money: held,
      after: null,
      primary: action('message', `Message ${helper}`, 'quiet', 'chat-bubble-outline'),
      show: NO_BLOCKS,
    };
  }

  // I.2 — approved, the payment is finishing. The submission says approved but
  // the job row doesn't say completed yet (lifecycle.paying). Never "working".
  if (lifecycle.paying) {
    return {
      ...base,
      screenId: 'I.2',
      stageKey: 'paying',
      step: JOB_STEP.finished,
      stage: stepDetail(JOB_STEP.finished, honor ? 'Finishing up' : `Paying ${helper}`),
      now: input.payingSlow ? "We're confirming the payment." : honor ? `You approved ${helper}'s work.` : `Paying ${helper}…`,
      means: input.payingSlow
        ? "You approved the work. It's taking a little longer than usual to show here. You don't need to do anything."
        : honor
          ? 'It was for honor, so no money moves. This page updates by itself in a moment.'
          : `You approved the work. Bounty is sending your ${amount} to ${helper}. This page updates by itself.`,
      money: honor ? null : { kind: 'held', text: `Bounty is releasing your ${amount} to ${helper}.` },
      after: null,
      primary: action('back_to_jobs', 'Back to My Jobs', 'quiet'),
      show: NO_BLOCKS,
    };
  }

  switch (lifecycle.status) {
    case 'review_needed': {
      const n = imageCount(input.submission?.proof_items);
      return {
        ...base,
        screenId: 'H',
        stageKey: 'reviewing',
        step: JOB_STEP.reviewing,
        stage: stepLine(JOB_STEP.reviewing),
        now: `${Helper} says the job is done.`,
        means:
          n > 0
            ? `${Helper} sent a note and ${photos(n)}. Look at them, and check the work yourself if you can.`
            : `${Helper} sent a note. Read it, and check the work yourself if you can.`,
        money: held,
        after: honor ? 'You decide whether to approve it.' : 'You decide whether to approve and pay.',
        primary: action('review_work', 'Review the completed work', 'primary'),
        show: { ...NO_BLOCKS, proofPhotos: n > 0, deadline: reviewDeadlineFor(input, firstName(helperFull), now) },
      };
    }

    case 'in_progress':
    case 'cancellation_requested': {
      if (input.submission?.status === 'revision_requested') {
        return {
          ...base,
          screenId: 'G',
          stageKey: 'change_requested',
          step: JOB_STEP.working,
          stage: stepLine(JOB_STEP.working),
          now: `You asked ${helper} for a change.`,
          means: `${Helper} will send the work again when it's done. You don't need to do anything until then.`,
          money: held,
          after: 'You review the work again and decide about payment.',
          primary: action('message', `Message ${helper}`, 'quiet', 'chat-bubble-outline'),
          show: { ...NO_BLOCKS, lastMessage: true, story: true, helperIdLine: true },
        };
      }
      // E.2 — silent: no word from the helper for silenceThresholdHours since
      // the later of the hire and their last message (E2E-04).
      if (input.hired?.phase === 'silent') {
        const day = sinceDay(input.hired.silentSince, now);
        const extra = [
          FOCUS_POLICY.supportReplyTime ? `If you tell us, we'll reply within ${FOCUS_POLICY.supportReplyTime}.` : null,
          FOCUS_POLICY.disputeRefundDestination && !honor
            ? `If ${helper} can't do the job, your ${amount} goes back to ${FOCUS_POLICY.disputeRefundDestination}.`
            : null,
        ].filter(Boolean);
        return {
          ...base,
          screenId: 'E.2',
          stageKey: 'silent',
          step: JOB_STEP.working,
          stage: stepDetail(JOB_STEP.working, `Waiting to hear from ${helper}`),
          now: day ? `You haven't heard from ${helper} since ${day}.` : `You haven't heard from ${helper}.`,
          means: [`People are sometimes just busy. Message ${helper}, or tell us and we'll help.`, ...extra].join(' '),
          money: held,
          after: null,
          primary: action('message', `Message ${helper}`, 'primary', 'chat-bubble-outline'),
          secondary: [
            // A bordered, full-width button tied to the silence, not a text
            // link: 2 of 2 posters missed the link (Whole-Job Test rerun).
            action('report_no_reply', `Tell us ${helper} hasn't replied`, 'secondary', 'person-off'),
          ],
          show: { ...NO_BLOCKS, lastMessage: true },
        };
      }
      // Hired, and not a word yet: agree a day and time (E2E-05). Never
      // "working… you don't need to do anything".
      if (input.hired?.phase === 'hired') {
        const day = onDay(input.hired.hiredAt, now);
        const time = formatClock(input.hired.hiredAt);
        const chose = day ? `You chose ${helper} ${day}${time ? ` at ${time}` : ''}.` : null;
        const closed = othersClosedLine(input.hired.othersClosed ?? [], othersWereTold(input.hired.hiredAt));
        return {
          ...base,
          screenId: 'G.0',
          stageKey: 'hired',
          step: JOB_STEP.working,
          stage: stepDetail(JOB_STEP.working, 'Hired'),
          // Without a name, "Your helper is your helper." said nothing.
          now: helperFull ? `${Helper} is your helper.` : 'You chose a helper.',
          means: [chose, closed ? `${closed}.` : null].filter(Boolean).join(' ') || `You chose ${helper}.`,
          money: held,
          after: `Agree a day and time with ${helper}.`,
          primary: action('message', `Message ${helper}`, 'primary', 'chat-bubble-outline'),
          show: { ...NO_BLOCKS, story: true, helperIdLine: true },
        };
      }
      return {
        ...base,
        screenId: 'G',
        stageKey: 'working',
        step: JOB_STEP.working,
        stage: stepLine(JOB_STEP.working),
        now: `${Helper} is working on your job.`,
        means: `${Helper} will let you know here when it's done. You don't need to do anything until then.`,
        money: held,
        after: 'You review the work and decide about payment.',
        primary: action('message', `Message ${helper}`, 'quiet', 'chat-bubble-outline'),
        show: { ...NO_BLOCKS, lastMessage: true, story: true, helperIdLine: true },
      };
    }

    case 'open': {
      // E.3: nobody is hired until it's confirmed, and nothing here may charge again.
      if (input.paymentConfirmingFor) {
        const first = firstName(input.paymentConfirmingFor) ?? input.paymentConfirmingFor;
        const pending = pendingPaymentCopy(first);
        return {
          ...base,
          screenId: 'E.3',
          stageKey: 'payment_confirming',
          step: JOB_STEP.choosing,
          stage: stepLine(JOB_STEP.choosing),
          now: pending.now,
          means: pending.means,
          money: { kind: 'warn', text: pending.money },
          after: null,
          primary: action('back_to_jobs', 'Back to My Jobs', 'quiet'),
          show: NO_BLOCKS,
        };
      }
      const { money, checkAgain } = openJobMoney(input, amount);
      const more: StageAction<PosterActionKey>[] = [];
      if (input.applicantCount > 0) {
        const n = input.applicantCount;
        const window = formatExpiryWindow(input.expiryHours ?? DEFAULT_REQUEST_EXPIRY_HOURS);
        return {
          ...base,
          more,
          screenId: 'C',
          stageKey: 'choosing',
          step: JOB_STEP.choosing,
          stage: stepLine(JOB_STEP.choosing),
          now: n === 1 ? '1 person wants to help.' : `${n} people want to help.`,
          means: 'This is the My Jobs Section where you can manage all your posts and work.',
          money,
          after: 'The person you choose starts the work.',
          primary: action('see_people', n === 1 ? 'See this person' : 'See each person', 'primary'),
          show: { ...NO_BLOCKS, peopleStrip: true, offersCloseNote: `Offers close after ${window} if you don't answer.`, checkPaymentAgain: checkAgain },
        };
      }
      const waited = hoursSince(bounty.created_at, now);
      if (input.justPosted || waited < NUDGE_AFTER_HOURS) {
        return {
          ...base,
          more,
          screenId: 'A',
          stageKey: 'posted',
          step: JOB_STEP.posted,
          stage: stepLine(JOB_STEP.posted),
          // Straight from posting, the celebration and the confirmation have
          // both just said it's live (#1304 found the confirmation must), so
          // the page says what happens next instead of a third time (#1135).
          now: input.justPosted ? 'Hunters can see it now.' : 'Your bounty is live.',
          // "Let you know", not "send you a notification": the in-app notice,
          // badge and banner always come; a push only if the phone allows it.
          means: input.justPosted
            ? "When someone applies, we'll let you know and show them here."
            : "You're all set for now. Hunters can see it and apply. When someone does, we'll let you know and show them here.",
          money,
          after: 'You look at who applied and choose one person to hire.',
          // Straight from posting, the button names the place the bounty lives.
          primary: input.justPosted ? action('done', 'Go to My Jobs', 'primary') : action('done', 'Done', 'quiet'),
          show: { ...NO_BLOCKS, checkPaymentAgain: checkAgain },
        };
      }
      const days = Math.max(2, Math.floor(waited / 24));
      return {
        ...base,
        more,
        moreOpen: true,
        screenId: 'B',
        stageKey: 'posted',
        step: JOB_STEP.posted,
        stage: stepLine(JOB_STEP.posted),
        now: 'No one has applied yet.',
        means: `Your bounty is still live after ${days} days. A clear photo and a few details can help people decide.`,
        money,
        after: "We'll let you know as soon as someone applies.",
        primary: action('add_details', 'Add a photo or details', 'primary'),
        secondary: [action('keep_waiting', 'Keep waiting', 'text')],
        show: { ...NO_BLOCKS, checkPaymentAgain: checkAgain },
      };
    }

    case 'completed': {
      // Approved but the release is still settling.
      if (lifecycle.tone === 'progress') {
        return {
          ...base,
          screenId: 'I.3',
          stageKey: 'releasing',
          step: JOB_STEP.finished,
          stage: stepLine(JOB_STEP.finished),
          now: 'You approved the work.',
          means: lifecycle.explanation,
          money: honor ? null : { kind: 'held', text: `Bounty is releasing your ${amount} to ${helper}.` },
          after: lifecycle.nextStep || null,
          primary: action('back_to_jobs', 'Back to My Jobs', 'quiet'),
          show: NO_BLOCKS,
        };
      }
      const when = onDay(bounty.completed_at ?? bounty.updated_at, now);
      const canRate = input.canRate !== false;
      return {
        ...base,
        screenId: 'I.3',
        stageKey: 'finished',
        step: JOB_STEP.finished,
        stage: stepLine(JOB_STEP.finished),
        now: honor ? `Done. ${Helper} finished the job.` : `Done. Released to ${helper}.`,
        means: honor
          ? 'It was for honor, so no money moved. Your job is finished.'
          : // Not "received your $60": the review sheet just said they receive
            // the reward less the service fee.
            `${Helper} has been paid through Bounty. Your job is finished.`,
        money: honor
          ? null
          : { kind: 'released', text: `Released to ${helper}${when ? ` ${when}` : ''}. No fees for you.` },
        after: null,
        primary: canRate ? action('send_rating', 'Send rating', 'primary') : action('back_to_jobs', 'Back to My Jobs', 'quiet'),
        // Last and quiet, after the rating: puts this job's details back in the
        // composer for a poster who needs it done again (#1197).
        secondary: [
          ...(canRate ? [action('skip_rating', 'Skip and go to My Jobs', 'text')] : []),
          action('repost_this', 'Repost this bounty', 'text'),
        ],
        show: { ...NO_BLOCKS, rating: canRate },
      };
    }

    default: {
      // The time passed with nobody hired. The offers already in stay on the
      // page: hiding them left a poster who chose "Today" in the evening with
      // no way to hire anyone by morning (#1350). With none, the way on is a
      // new time for this job (#1354), as the expiry notice says.
      if (lifecycle.status === 'deadline_passed' && !bounty.accepted_by) {
        const { money, checkAgain } = openJobMoney(input, amount);
        const n = input.applicantCount;
        const offers = n > 0;
        const window = formatExpiryWindow(input.expiryHours ?? DEFAULT_REQUEST_EXPIRY_HOURS);
        return {
          ...base,
          screenId: 'past',
          stageKey: 'deadline_passed',
          step: offers ? JOB_STEP.choosing : JOB_STEP.posted,
          stage: offers ? stepLine(JOB_STEP.choosing) : stepDetail(JOB_STEP.posted, 'Time passed'),
          now: `${lifecycle.headline}.`,
          means: offers
            ? `${n === 1 ? '1 person' : `${n} people`} offered to help. Choose someone, then agree on a new time together.`
            : `Hunters can't see it in the feed any more. ${CHANGE_TIME_HINT}`,
          money,
          after: offers ? 'The person you choose starts the work.' : 'Hunters can see it and apply again.',
          primary: offers
            ? action('see_people', n === 1 ? 'See this person' : 'See each person', 'primary')
            : action('change_time', 'Change the time', 'primary'),
          show: {
            ...NO_BLOCKS,
            peopleStrip: offers,
            offersCloseNote: offers ? `Offers close after ${window} if you don't answer.` : null,
            checkPaymentAgain: checkAgain,
          },
        };
      }
      // Hired and late, cancelled, archived, removed: the resolver's own words.
      const hired = !!bounty.accepted_by && lifecycle.status === 'deadline_passed';
      return {
        ...base,
        screenId: 'past',
        stageKey: lifecycle.status === 'deadline_passed' ? 'deadline_passed' : 'closed',
        step: hired ? JOB_STEP.working : JOB_STEP.posted,
        stage: stepDetail(hired ? JOB_STEP.working : JOB_STEP.posted, lifecycle.headline),
        now: `${lifecycle.headline}.`,
        means: lifecycle.explanation,
        money: hired ? held : null,
        after: lifecycle.nextStep || null,
        primary: hired ? action('message', `Message ${helper}`, 'quiet', 'chat-bubble-outline') : action('repost', 'Post a new bounty', 'primary'),
        // Same size as "Post a new bounty" in a second colour, after an "or":
        // puts this job's details back in the composer so it can go up again.
        secondary: hired ? [] : [{ ...action('repost_this', 'Repost this bounty', 'accent'), orBefore: true }],
        show: NO_BLOCKS,
      };
    }
  }
}

/** The workspace header's context line: "$60 · Posted Monday", "$60 · Ada is your helper". */
export function posterHeaderMeta(input: Pick<PosterStageInput, 'bounty' | 'helperName'>, now: Date = new Date()): string {
  const amount = formatJobAmount(input.bounty.amount, input.bounty.is_for_honor);
  const helper = firstName(input.helperName);
  if (input.bounty.accepted_by && helper && input.bounty.status !== 'completed') return `${amount} · ${helper} is your helper`;
  const day = formatJobDay(input.bounty.created_at, now);
  return day ? `${amount} · Posted ${day}` : amount;
}

// ── D: one applicant at a time ───────────────────────────────────────────

export interface ApplicantInput {
  message?: string | null;
  distance_mi?: number | null;
  profile?: {
    username?: string | null;
    created_at?: string | null;
    averageRating?: number | null;
    ratingCount?: number | null;
    hunterCompleted?: number | null;
  } | null;
}

export interface ApplicantView {
  name: string;
  first: string;
  since: string | null;
  note: string | null;
  /** `kind: 'id'` marks the ID line, which carries the "What Bounty checks" link. */
  facts: { icon: string; text: string; muted?: boolean; kind?: 'id' }[];
  stage: string;
}

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** "About 2 miles away", "Under 1 mile away". Null when unknown. */
export function formatDistanceWords(miles: number | null | undefined): string | null {
  if (typeof miles !== 'number' || !Number.isFinite(miles) || miles < 0) return null;
  const n = Math.round(miles);
  if (n < 1) return 'Under 1 mile away';
  return n === 1 ? 'About 1 mile away' : `About ${n} miles away`;
}

/**
 * D. Only facts the app has: the ID line whenever the status is known,
 * verified or not (the screen decides with profileIdVerified; words in
 * id-check-copy.ts), so silence is never read as "Bounty doesn't check"; the rating only
 * from MIN_RATING_SAMPLE ratings up, "No reviews yet" when there are none,
 * and nothing in between; distance only when the server stamped it.
 *
 * DESIGN-GAP: with 1-2 ratings the rating line is left out: an average below
 * MIN_RATING_SAMPLE isn't shown, and "No reviews yet" would be false.
 */
export function describeApplicant(
  req: ApplicantInput,
  /** `verified` undefined = not known (no public profile row): no ID line rather than a guessed "not verified". */
  opts: { index: number; total: number; verified?: boolean; online?: boolean }
): ApplicantView {
  const name = req.profile?.username?.trim() || 'This person';
  const first = firstName(name) ?? name;
  const created = req.profile?.created_at ? new Date(req.profile.created_at) : null;
  const since =
    created && !Number.isNaN(created.getTime()) ? `On Bounty since ${MONTHS[created.getMonth()]} ${created.getFullYear()}` : null;
  const note = req.message?.trim() ? `“${req.message.trim()}”` : null;
  const facts: ApplicantView['facts'] = [];
  if (typeof opts.verified === 'boolean') {
    const id = describeIdLine(req.profile?.username, opts.verified);
    facts.push({ icon: id.icon, text: id.text, muted: !id.verified, kind: 'id' });
  }
  const count = Number(req.profile?.ratingCount ?? 0) || 0;
  const avg = Number(req.profile?.averageRating);
  if (count >= MIN_RATING_SAMPLE && Number.isFinite(avg) && avg > 0) {
    facts.push({ icon: 'star', text: `${avg.toFixed(1)} out of 5 from ${count} reviews` });
  } else if (count === 0) {
    facts.push({ icon: 'star-outline', text: 'No reviews yet', muted: true });
  }
  const done = Number(req.profile?.hunterCompleted ?? 0) || 0;
  if (done > 0) facts.push({ icon: 'task-alt', text: `${done} ${done === 1 ? 'job' : 'jobs'} done on Bounty` });
  const distance = formatDistanceWords(req.distance_mi);
  if (opts.online) facts.push({ icon: 'computer', text: 'Online' });
  else facts.push(distance ? { icon: 'place', text: distance } : { icon: 'location-off', text: 'Distance not shown', muted: true });
  return { name, first, since, note, facts, stage: stepDetail(JOB_STEP.choosing, `Person ${opts.index + 1} of ${opts.total}`) };
}

/** 4b's line under the name: "4.8 · 14 jobs · about 2 miles away", from D's own facts. */
export function describeApplicantBrief(view: ApplicantView): string | null {
  const fact = (icon: string) => view.facts.find((f) => f.icon === icon)?.text ?? null;
  const rating = fact('star')?.match(/^[\d.]+/)?.[0] ?? null;
  const jobs = fact('task-alt')?.replace(/ done on Bounty$/, '') ?? null;
  const place = fact('place') ?? fact('computer');
  const parts = [rating, jobs, place ? (rating || jobs ? place.charAt(0).toLowerCase() + place.slice(1) : place) : null].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

// ── E: hiring confirmation (AcceptFundingGate) ───────────────────────────

/** "Priya's and Sam's offers close", "Priya's offer closes", "The other 4 offers close". */
export function othersCloseLine(names: readonly string[]): string {
  const firsts = names.map((n) => firstName(n) ?? n).filter(Boolean);
  if (firsts.length === 0) return 'Other offers close';
  if (firsts.length === 1) return `${firsts[0]}'s offer closes`;
  if (firsts.length > 3) return `The other ${firsts.length} offers close`;
  const owned = firsts.map((n) => `${n}'s`);
  return `${owned.slice(0, -1).join(', ')} and ${owned[owned.length - 1]} offers close`;
}

export interface HireCopyInput {
  hunterName: string;
  /** The reward. */
  amount: number;
  /** What the card is charged now (0 when the balance covers it). */
  charge: number;
  /** What comes from the Bounty balance. */
  fromBalance: number;
  /** A saved card will be charged (vs Apple Pay / the payment sheet). */
  paysByCard: boolean;
  otherApplicantNames?: readonly string[];
}

/**
 * DESIGN-GAP: the handoff adds "We'll tell you as soon as it is.", but no
 * notification fires when a deposit confirms, so it is left out; the screen
 * updates itself when the server confirms.
 */
function pendingPaymentCopy(first: string) {
  const known = first !== 'this hunter';
  return {
    now: "We're still confirming your payment.",
    means: `Please don't pay again. ${known ? `${first} isn't` : "The person you chose isn't"} your helper until it's confirmed.`,
    money: 'Your card payment is being confirmed. We check before any other charge.',
  };
}

export function describeHire(input: HireCopyInput) {
  const first = firstName(input.hunterName) ?? input.hunterName;
  const amount = formatJobAmount(input.amount);
  const charge = formatJobAmount(input.charge);
  const balance = formatJobAmount(input.fromBalance);
  const needsPayment = input.charge > 0;
  const source = !needsPayment
    ? 'From your Bounty balance.'
    : input.fromBalance > 0
      ? `${balance} from your Bounty balance and ${charge} from ${input.paysByCard ? 'your card' : 'your payment method'}.`
      : `${charge} from ${input.paysByCard ? 'your card' : 'your payment method'}.`;
  return {
    back: `Back to ${first}`,
    title: `Choose ${first} for ${amount}?`,
    label: `WHAT HAPPENS WHEN YOU CHOOSE ${first.toUpperCase()}`,
    items: [
      { icon: 'payments', title: `You pay ${amount} now`, detail: source },
      // The hire is where "what if they don't show up?" is asked: the job's
      // Help sheet has "<name> hasn't replied or didn't come" (help-options.ts),
      // and nothing is released without the poster's approval.
      {
        icon: 'lock',
        title: 'Bounty holds it',
        detail: `${first} is paid only after you say the job is done. If they don't show up, tap Help on your job.`,
      },
      // TODO(E) Q-ENG-1: confirm the other offers are declined and the people
      // told when someone is chosen; this line only says their offers close.
      { icon: 'mark-email-read', title: othersCloseLine(input.otherApplicantNames ?? []), detail: 'Your job stops taking new offers.' },
      { icon: 'construction', title: `${first} starts the work`, detail: 'You can message each other any time.' },
    ],
    note: 'No fees for you.',
    primary: needsPayment ? `Pay ${charge} and choose ${first}` : `Choose ${first}`,
    /** The pay button once the sheet steers the poster to a card: it opens card entry. */
    primaryByCard: needsPayment ? `Pay ${charge} by card and choose ${first}` : `Choose ${first}`,
    cancel: 'Not yet',
    /** E.3, while a payment is still confirming. */
    pending: pendingPaymentCopy(first),
  };
}

// ── The job chat, poster side (/tabs/bounty-thread/[bountyId]?role=poster) ──
// The poster's words in the chat with one helper. Strings both sides see
// come from shared-job-copy.ts; this side never says hunter, applicant,
// escrow or bounty (Whole-Job Test 2026-11-24, E2E-13).

export const POSTER_THREAD_COPY = {
  /** The chip and the header button: both open the poster's job page. */
  seeJob: 'See the job',
  /** Before an offer exists there is nobody to message. */
  noOffersComposer: 'When someone offers to help, they show up here and on your job page.',
  messageButton: (helper: string) => `Message ${helper}`,
  sayNoTitle: (helper: string) => `Not this time for ${helper}?`,
  sayNoBody: (helper: string) => `${helper}'s offer will be removed. Your job stays open, and everyone else's offers stay as they are.`,
  sayNoKeep: 'Keep the offer',
  sayNoConfirm: 'Remove offer',
  sayNoButton: 'Not this time',
  sayNoA11y: (helper: string) => `Not this time: remove ${helper}'s offer`,
  chooseButton: 'Choose',
  chooseA11y: (helper: string) => `Choose ${helper}`,
  cardEyebrow: 'Your job',
  /** On "The job was cancelled": opens the job page, whose money box says where the money is. */
  seeJobMoney: 'See the job for where your money is',
  waitingOnReply: (helper: string) => `Waiting on ${helper} to respond to your request.`,
} as const;

/** The helper as the poster's chat names them: their public name, or "your helper". */
export function posterThreadHelper(otherName: string | null): { name: string; Name: string } {
  const name = otherName?.trim() || null;
  return { name: name ?? 'your helper', Name: name ?? 'Your helper' };
}

/**
 * The poster's words for one timeline card. Labels (the small line above the
 * title) and anything else both sides see are shared-job-copy.ts's.
 */
export function posterThreadCard(input: ThreadCardInput): ThreadCardCopy {
  const S = SHARED_THREAD_CARD;
  const { name, Name } = posterThreadHelper(input.otherName);
  const amount = formatJobAmount(input.amount);
  switch (input.kind) {
    case 'posted':
      return { label: S.postedLabel, title: input.title };
    case 'applied':
      return { label: S.offerLabel, title: `${Name} offered to help` };
    case 'application_declined':
      return {
        label: S.offerLabel,
        title: input.meta?.hiredSomeoneElse
          ? 'You chose someone else'
          : input.meta?.systemClosed
            ? S.offerClosed
            : 'You said no to this offer',
      };
    case 'hired':
      // No money line: the strip above says what Bounty holds, from the job's state.
      return { label: S.hiredLabel, title: `You chose ${name}` };
    case 'work_submitted':
      return {
        label: Number(input.meta?.revisionCount ?? 0) > 0 ? S.resubmittedLabel : '',
        title: `${Name} says it's done`,
        ...(input.action === 'review_and_pay' ? { cta: 'Review the completed work' } : {}),
      };
    case 'revision_requested':
      return { label: '', title: 'You asked for changes' };
    case 'paid': {
      if (input.isForHonor) return { label: S.honorLabel, title: S.honorTitle };
      const released = input.paymentState === 'released';
      return {
        label: released ? S.releasedLabel : S.payingLabel,
        title: amount,
        // Released only once the server says so (paymentState), as on the job page.
        subtitle: released ? `Released to ${name}` : `Paying ${name}…`,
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
        ? {
            label: S.cancelLabel,
            title: S.cancelApprovedTitle,
            // Nothing about money here: the job page's money box says where it is.
            ...(input.action === 'see_job_money' ? { cta: POSTER_THREAD_COPY.seeJobMoney } : {}),
          }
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
