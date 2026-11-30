/**
 * Turns the records My Jobs loads into the jobs and offers it shows.
 *
 * Pure: the lifecycle resolver and the latest submission are passed in as
 * lookups, so every state the tab can show is covered by
 * __tests__/unit/my-jobs/build-my-jobs.test.ts without React or a network.
 *
 * Where a job is comes from jobStage (lib/utils/job-stage.ts), the same call
 * the job page and the job chat make, so a card can't say something the job
 * page doesn't (refactor/single-job-stage). This file only gathers the
 * inputs from the list's records and draws the answer as a card: the status
 * line is the stage's headline, the detail its meaning and money line, the
 * button its next step, and the rank comes from the stage key.
 */
import { calculateHunterEarnings } from '../constants/fees';
import type { BountyRequestWithDetails } from '../services/bounty-request-service';
import type { CompletionSubmission } from '../services/completion-service';
import type { Bounty } from '../services/database.types';
import type { Conversation } from '../types';
import type { BountyLifecycleInput, BountyLifecycleState, BountyLifecycleTone } from '../utils/bounty-lifecycle';
import { jobStage, type HunterJobStage, type PosterJobStage } from '../utils/job-stage';
import type { StageKey } from '../utils/stage-copy-types';
import { sortJobs } from './featured-job';
import { firstName, formatJobAmount, formatJobDay, getBountyCategoryIcon, getBountyCoverUri } from './format';
import { usableName } from '../services/public-names';
import { FOCUS_POLICY } from '../constants/focus-policy';
import { resolveHiredPhase, type HiredPhaseResult } from '../utils/hired-phase';
import type { IconName, JobRank, JobSide, JobStatusLine, JobTarget, MyJob, MyJobsModel, MyOffer } from './types';
import { JOB_RANK } from './types';
import { isLiveJob, threadsThatCountForJob } from '../messaging/pair-job-threads';

export interface BuildMyJobsInput {
  viewerId: string;
  /** Bounties the viewer posted, already filtered for management (no archived/deleted). */
  postedBounties: readonly Bounty[];
  /** The viewer's own applications, with their bounty attached. */
  hunterRequests: readonly BountyRequestWithDetails[];
  /** Pending applications on the viewer's open bounties, keyed by bounty id. */
  pendingApplicationsByBounty: ReadonlyMap<string, readonly BountyRequestWithDetails[]>;
  conversations: readonly Conversation[];
  /** Bounty ids the viewer removed from their own list as a hunter. */
  hiddenBountyIds?: ReadonlySet<string>;
  getLifecycle: (bounty: Bounty, variant: 'owner' | 'hunter') => BountyLifecycleState;
  getSubmission: (bountyId: string) => CompletionSubmission | null | undefined;
  /**
   * The per-job overlays the list reads (an open problem report, a pending
   * request to cancel and who asked): the same ones getLifecycle resolves with.
   */
  getOverlay?: (bounty: Bounty) => Partial<BountyLifecycleInput>;
  /** When the helper was chosen on a job the viewer posted (the accepted offer's accepted_at). */
  getHireTime?: (bountyId: string) => string | null | undefined;
  /**
   * The other person's public name by user id (lib/services/public-names.ts).
   * Preferred over a conversation's name, and bounties.username is never
   * used: it is a stored copy that defaults to '@user_unknown' (E2E-13).
   */
  publicNames?: ReadonlyMap<string, string>;
  /**
   * The last message a PERSON sent in each conversation, by conversation id
   * (lib/services/last-person-message.ts): never the server's event cards
   * ("Applied to this bounty.") or the app's hire welcome (E2E-12). Absent:
   * no quote, rather than the conversation's raw last message.
   */
  lastPersonMessages?: ReadonlyMap<string, string | null>;
  now?: Date;
}

/** The accepted offer's accepted_at (on the row, not on the declared type). */
function acceptedAtOf(request: BountyRequestWithDetails): string | null {
  return (request as { accepted_at?: string | null }).accepted_at ?? null;
}

/**
 * Hired, nothing sent yet: hired / working / silent, by the same rule as the
 * job pages (lib/utils/hired-phase.ts), from when the helper last sent a
 * message themselves in the threads that speak for this job
 * (threadsForStage): its own thread, plus threads with no job on them when
 * it is the pair's only live job. Another job's thread never counts. The hire
 * time bounds it, so a message before the hire never counts as work (for an
 * untagged thread that is the "only after the hire" rule: its latest message
 * is before the hire only if all of them are).
 *
 * Null (unknown, so no job is called quiet) when the hire time is missing, or
 * when the conversation list doesn't carry the person-message columns
 * (get_conversation_summaries' fallback path).
 */
export function hiredPhaseFromThread(
  threads: readonly Conversation[],
  helperIs: 'other' | 'me',
  hiredAt: string | null | undefined,
  now: Date
): HiredPhaseResult | null {
  if (threads.length === 0 || !hiredAt) return null;
  const values = threads.map((t) => (helperIs === 'other' ? t.otherLastMessageAt : t.myLastMessageAt));
  if (values.every((v) => v === undefined)) return null;
  return resolveHiredPhase({
    hiredAt,
    helperLastMessageAt: latest(...values),
    thresholdHours: FOCUS_POLICY.silenceThresholdHours,
    now,
  });
}

/**
 * How many jobs the viewer and `personId` have going together (hired, not
 * over), from both sides of My Jobs: jobs the viewer posted and gave to them,
 * and jobs they posted that the viewer was chosen for.
 */
export function liveJobCountWith(input: BuildMyJobsInput, personId: string | null): number {
  if (!personId) return 0;
  const ids = new Set<string>();
  const pair: [string, string] = [String(input.viewerId), String(personId)];
  for (const b of input.postedBounties) {
    if (String(b.accepted_by ?? '') !== String(personId)) continue;
    if (isLiveJob({ status: b.status != null ? String(b.status) : null, acceptedBy: String(b.accepted_by) }, pair)) ids.add(String(b.id));
  }
  for (const r of input.hunterRequests) {
    const b = r.bounty;
    if (!b || String(b.poster_id || b.user_id || '') !== String(personId)) continue;
    if (String(b.accepted_by ?? '') !== String(input.viewerId)) continue;
    if (isLiveJob({ status: b.status != null ? String(b.status) : null, acceptedBy: String(b.accepted_by) }, pair)) ids.add(String(b.id));
  }
  return ids.size;
}

/** The pair's threads that speak for one job's stage (lib/messaging/pair-job-threads.ts). */
function threadsForStage(
  pair: readonly Conversation[],
  bountyId: string,
  input: BuildMyJobsInput,
  personId: string | null
): Conversation[] {
  const { tagged, untagged } = threadsThatCountForJob(pair, bountyId, liveJobCountWith(input, personId));
  return [...tagged, ...untagged];
}

function pairConversations(
  conversations: readonly Conversation[],
  viewerId: string,
  counterpartId: string | null
): Conversation[] {
  if (!counterpartId) return [];
  return conversations.filter((c) => {
    if (c.isGroup) return false;
    const parts = (c.participantIds || []).map(String);
    return parts.includes(String(viewerId)) && parts.includes(String(counterpartId));
  });
}

function conversationName(conv: Conversation | null | undefined): string | null {
  return usableName(conv?.name);
}

/**
 * The other person on a job: this job's own thread (the only source of its
 * unread count and coordination state — another job's conversation with the
 * same person must never mark this one as needing a reply), plus their name,
 * which any conversation with them can supply, and every conversation the
 * two share (threadsForStage picks the ones that count for the phase).
 */
function findCounterpart(
  conversations: readonly Conversation[],
  viewerId: string,
  counterpartId: string | null,
  bountyId: string,
  publicNames?: ReadonlyMap<string, string>
): { thread: Conversation | null; pair: Conversation[]; name: string | null } {
  const pair = pairConversations(conversations, viewerId, counterpartId);
  const thread = pair.find((c) => String(c.bountyId) === bountyId) ?? null;
  const publicName = counterpartId ? usableName(publicNames?.get(String(counterpartId))) : null;
  return {
    thread,
    pair,
    name: publicName ?? conversationName(thread) ?? pair.map((c) => conversationName(c)).find(Boolean) ?? null,
  };
}

/**
 * When a missed deadline became a problem. `end_date` is the job's deadline;
 * `deadline` is the time-sensitive variant.
 */
function deadlineAt(bounty: Bounty): string | null {
  return (bounty as Bounty & { end_date?: string | null }).end_date ?? bounty.deadline ?? updatedAt(bounty);
}

/**
 * When the bounty row last changed. `updated_at` is selected with the row but
 * isn't on the shared Bounty type, so it is read defensively.
 */
function updatedAt(bounty: Bounty): string | null {
  const value = (bounty as Bounty & { updated_at?: string | null }).updated_at;
  return value || bounty.created_at || null;
}

function latest(...isos: (string | null | undefined)[]): string | null {
  return isos.filter((v): v is string => !!v).sort().pop() ?? null;
}

function earliest(...isos: (string | null | undefined)[]): string | null {
  return isos.filter((v): v is string => !!v).sort()[0] ?? null;
}

function quote(text: string | null | undefined): string | null {
  const t = text?.trim();
  return t ? `“${t}”` : null;
}

function join(...parts: (string | null | undefined | false)[]): string {
  return parts.filter(Boolean).join(' · ');
}

function sentence(...parts: (string | null | undefined | false)[]): string {
  return parts.filter(Boolean).join(' ');
}

/** "3 people want to help." → "3 people want to help": a card's status is a line, not a sentence. */
function statusText(headline: string): string {
  return headline.replace(/\.$/, '');
}

// ── How a card draws a stage ─────────────────────────────────────────────
// The stage itself is jobStage's (lib/utils/job-stage.ts), the same answer
// the job page and the chat give. These tables only say how My Jobs draws
// it: the icon and tone beside the status line, and where the job sorts
// (JOB_RANK, the design's "Which job is featured").

interface CardLook {
  icon: IconName;
  tone: BountyLifecycleTone;
  rank: JobRank;
}

const POSTED_LOOK: Record<StageKey, CardLook> = {
  posted: { icon: 'hourglass-empty', tone: 'progress', rank: JOB_RANK.waiting },
  choosing: { icon: 'groups', tone: 'action', rank: JOB_RANK.newOffers },
  payment_confirming: { icon: 'payments', tone: 'warning', rank: JOB_RANK.waiting },
  not_chosen: { icon: 'block', tone: 'neutral', rank: JOB_RANK.finished },
  hired: { icon: 'handshake', tone: 'progress', rank: JOB_RANK.waiting },
  working: { icon: 'construction', tone: 'progress', rank: JOB_RANK.waiting },
  silent: { icon: 'hourglass-empty', tone: 'warning', rank: JOB_RANK.waitingOnYou },
  change_requested: { icon: 'edit-note', tone: 'progress', rank: JOB_RANK.waiting },
  reviewing: { icon: 'task-alt', tone: 'action', rank: JOB_RANK.waitingOnYou },
  paying: { icon: 'payments', tone: 'progress', rank: JOB_RANK.waiting },
  releasing: { icon: 'check-circle', tone: 'positive', rank: JOB_RANK.finished },
  finished: { icon: 'check-circle', tone: 'positive', rank: JOB_RANK.finished },
  paused: { icon: 'support-agent', tone: 'warning', rank: JOB_RANK.problem },
  cancel_requested: { icon: 'gavel', tone: 'warning', rank: JOB_RANK.problem },
  deadline_passed: { icon: 'schedule', tone: 'warning', rank: JOB_RANK.waitingOnYou },
  closed: { icon: 'cancel', tone: 'neutral', rank: JOB_RANK.finished },
};

const DOING_LOOK: Record<StageKey, CardLook> = {
  ...POSTED_LOOK,
  choosing: { icon: 'hourglass-empty', tone: 'progress', rank: JOB_RANK.waiting },
  hired: { icon: 'handshake', tone: 'action', rank: JOB_RANK.waitingOnYou },
  working: { icon: 'construction', tone: 'progress', rank: JOB_RANK.working },
  change_requested: { icon: 'edit-note', tone: 'action', rank: JOB_RANK.waitingOnYou },
  reviewing: { icon: 'hourglass-empty', tone: 'progress', rank: JOB_RANK.waiting },
  releasing: { icon: 'task-alt', tone: 'positive', rank: JOB_RANK.finished },
  finished: { icon: 'task-alt', tone: 'positive', rank: JOB_RANK.finished },
};

/** Over: the card lists under past jobs and never needs the viewer. */
const OVER: ReadonlySet<StageKey> = new Set<StageKey>(['releasing', 'finished', 'closed', 'not_chosen']);

/** The stage's next step a card can take the viewer to. Anything else opens the job. */
const CARD_ACTIONS: ReadonlySet<string> = new Set([
  'message',
  'see_people',
  'review_work',
  'respond_cancellation',
  'see_report',
  'add_details',
  'tell_done',
]);

/** The card's button, from the stage's next step: "Message Ana" opens the chat, the rest the job. */
function cardCta(
  stage: { stageKey: StageKey; nextAction: { key: string; label: string } | null },
  workspace: JobTarget,
  thread: JobTarget,
  over: { label: string }
): { label: string; target: JobTarget } {
  if (OVER.has(stage.stageKey)) return { label: over.label, target: workspace };
  const next = stage.nextAction;
  if (!next || !CARD_ACTIONS.has(next.key)) return { label: 'Open the job', target: workspace };
  return { label: next.label, target: next.key === 'message' ? thread : workspace };
}

/**
 * What it means, then the money line when the sentence doesn't already say
 * it. A change the poster asked for is quoted in its place: it is what the
 * helper needs to read (the job page shows it in its own box).
 */
function cardDetail(stage: {
  stageKey: StageKey;
  view: { means: string; show?: object };
  moneyLine: { text: string } | null;
}): string {
  const money = stage.stageKey === 'paying' || stage.stageKey === 'releasing' ? null : stage.moneyLine?.text;
  const asked = (stage.view.show as { changeRequested?: string | null } | undefined)?.changeRequested;
  return sentence(quote(asked) ?? stage.view.means, money);
}

/** The pending request to cancel, as jobStage takes it, from the list's overlay. */
function cancellationFrom(overlay: Partial<BountyLifecycleInput>) {
  const by = overlay.cancellationRequestedByRole ?? null;
  return by ? { requesterType: by } : null;
}

interface JobDraft {
  rank: JobRank;
  status: JobStatusLine;
  detail: string | null;
  cta: { label: string; target: JobTarget };
  attentionSince: string | null;
}

/** Overlays an unread message on a job whose own state is less urgent than a message. */
function withUnread(
  draft: JobDraft,
  conv: Conversation | null,
  name: string | null,
  side: JobSide,
  bountyId: string,
  withId: string | null,
  lastPersonMessages?: ReadonlyMap<string, string | null>
): JobDraft {
  if (!conv || (conv.unread ?? 0) <= 0 || draft.rank <= JOB_RANK.newMessage) return draft;
  const who = name ?? 'Someone';
  return {
    rank: JOB_RANK.newMessage,
    status: { icon: 'chat-bubble-outline', text: `${who} sent you a message`, tone: 'action' },
    // Only what a person wrote (E2E-12): the conversation's raw last message
    // can be the server's "Applied to this bounty." in the helper's name.
    detail: quote(lastPersonMessages?.get(conv.id) ?? null) ?? draft.detail,
    cta: { label: name ? `Reply to ${name}` : 'Reply', target: { kind: 'thread', side, bountyId, withId } },
    attentionSince: conv.updatedAt ?? draft.attentionSince,
  };
}

// ── Jobs the viewer posted ────────────────────────────────────────────────

/**
 * The poster's stage for one posted job, from the records My Jobs loaded:
 * the same jobStage call the job page makes. My Jobs doesn't read the open
 * job's charge, the offer-expiry window or whether the poster already rated,
 * so those lines are left out rather than guessed.
 */
export function postedJobStage(bounty: Bounty, input: BuildMyJobsInput): PosterJobStage {
  return postedStageAndPhase(bounty, input).stage;
}

function postedStageAndPhase(bounty: Bounty, input: BuildMyJobsInput): { stage: PosterJobStage; phase: HiredPhaseResult | null } {
  const now = input.now ?? new Date();
  const bountyId = String(bounty.id);
  const lifecycle = input.getLifecycle(bounty, 'owner');
  const overlay = input.getOverlay?.(bounty) ?? {};
  const offers = bounty.status === 'open' ? input.pendingApplicationsByBounty.get(bountyId) ?? [] : [];
  const helperId = bounty.accepted_by ? String(bounty.accepted_by) : null;
  const { pair, name: helperFull } = findCounterpart(input.conversations, input.viewerId, helperId, bountyId, input.publicNames);
  const submission = input.getSubmission(bountyId);
  const hiredAt = input.getHireTime?.(bountyId) ?? null;
  const phase =
    bounty.status === 'in_progress' && submission?.status !== 'revision_requested'
      ? hiredPhaseFromThread(threadsForStage(pair, bountyId, input, helperId), 'other', hiredAt, now)
      : null;
  const stage = jobStage('poster', {
    bounty,
    lifecycle,
    helperName: helperFull,
    applicantCount: offers.length,
    submission,
    hasDispute: !!overlay.hasDispute,
    cancellation: cancellationFrom(overlay),
    openJobCharge: null,
    hired: phase ? { ...phase, hiredAt, othersClosed: [] } : null,
    hiredAt,
    now,
  });
  return { stage, phase };
}

function buildPostedJob(bounty: Bounty, input: BuildMyJobsInput): MyJob {
  const now = input.now ?? new Date();
  const bountyId = String(bounty.id);
  const lifecycle = input.getLifecycle(bounty, 'owner');
  const offers = bounty.status === 'open' ? input.pendingApplicationsByBounty.get(bountyId) ?? [] : [];
  const helperId = bounty.accepted_by ? String(bounty.accepted_by) : null;
  const { thread: conv, name: helperFull } = findCounterpart(input.conversations, input.viewerId, helperId, bountyId, input.publicNames);
  const helper = firstName(helperFull);
  const amount = formatJobAmount(bounty.amount, bounty.is_for_honor);
  const submission = input.getSubmission(bountyId);
  const workspace: JobTarget = { kind: 'workspace', side: 'posted', bountyId };
  const thread: JobTarget = { kind: 'thread', side: 'posted', bountyId, withId: helperId };

  const { stage, phase } = postedStageAndPhase(bounty, input);
  const look = POSTED_LOOK[stage.stageKey];
  const finished = OVER.has(stage.stageKey);
  const attentionSince =
    stage.stageKey === 'reviewing'
      ? submission?.submitted_at ?? updatedAt(bounty)
      : stage.stageKey === 'choosing'
        ? earliest(...offers.map((o) => o.created_at))
        : stage.stageKey === 'silent'
          ? phase?.silentSince ?? updatedAt(bounty)
          : stage.stageKey === 'deadline_passed'
            ? deadlineAt(bounty)
            : stage.stageKey === 'posted'
              ? bounty.created_at
              : updatedAt(bounty);
  let draft: JobDraft = {
    rank: look.rank,
    status: { icon: look.icon, text: statusText(stage.headline), tone: look.tone },
    detail: cardDetail(stage),
    cta: cardCta(stage, workspace, thread, { label: 'See the summary' }),
    attentionSince,
  };

  if (!finished) draft = withUnread(draft, conv, helper, 'posted', bountyId, helperId, input.lastPersonMessages);

  const posted = formatJobDay(bounty.created_at, now);
  const newestOffer = formatJobDay(latest(...offers.map((o) => o.created_at)), now);
  return {
    key: `posted:${bountyId}`,
    bountyId,
    side: 'posted',
    bounty,
    lifecycle,
    stageKey: stage.stageKey,
    step: stage.step,
    stageLine: stage.view.stage,
    nextStepLabel: stage.nextAction?.label ?? null,
    rank: draft.rank,
    needsYou: draft.rank <= JOB_RANK.newMessage && !finished,
    finished,
    title: bounty.title,
    contextLine: helperId && !finished
      ? join(helper ? `${helper} is your helper` : 'You chose a helper', amount)
      : join(posted ? `Posted ${posted}` : null, amount),
    status: draft.status,
    detail: draft.detail,
    historyLine: offers.length > 0 && newestOffer ? join(posted && `Posted ${posted}`, `newest offer ${newestOffer}`) : null,
    cta: draft.cta,
    counterpartName: helperFull,
    unread: conv?.unread ?? 0,
    coverUri: getBountyCoverUri(bounty.attachments_json),
    icon: getBountyCategoryIcon(bounty.category),
    attentionSince: draft.attentionSince,
    pendingOfferCount: offers.length,
  };
}

// ── Work the viewer is doing ─────────────────────────────────────────────

/** The helper's stage for work they were chosen for: the job page's jobStage call. */
export function doingJobStage(request: BountyRequestWithDetails, input: BuildMyJobsInput): HunterJobStage {
  return doingStageAndPhase(request, input).stage;
}

function doingStageAndPhase(request: BountyRequestWithDetails, input: BuildMyJobsInput): { stage: HunterJobStage; phase: HiredPhaseResult | null } {
  const now = input.now ?? new Date();
  const bounty = request.bounty;
  const bountyId = String(bounty.id);
  const lifecycle = input.getLifecycle(bounty, 'hunter');
  const overlay = input.getOverlay?.(bounty) ?? {};
  const posterId = String(bounty.poster_id || bounty.user_id || '') || null;
  const { pair, name: posterFull } = findCounterpart(input.conversations, input.viewerId, posterId, bountyId, input.publicNames);
  const phase =
    bounty.status === 'in_progress'
      ? hiredPhaseFromThread(threadsForStage(pair, bountyId, input, posterId), 'me', acceptedAtOf(request), now)
      : null;
  const stage = jobStage('hunter', {
    bounty,
    lifecycle,
    posterName: posterFull,
    requestStatus: request.status,
    requestRejectionSource: request.rejection_source ?? null,
    submission: input.getSubmission(bountyId),
    hasDispute: !!overlay.hasDispute,
    cancellation: cancellationFrom(overlay),
    hired: phase ? { phase: phase.phase, silentSince: phase.silentSince } : null,
    now,
  });
  return { stage, phase };
}

function buildDoingJob(request: BountyRequestWithDetails, input: BuildMyJobsInput): MyJob {
  const now = input.now ?? new Date();
  const bounty = request.bounty;
  const bountyId = String(bounty.id);
  const lifecycle = input.getLifecycle(bounty, 'hunter');
  const posterId = String(bounty.poster_id || bounty.user_id || '') || null;
  // Never bounties.username: a stored copy that defaults to '@user_unknown'.
  const { thread: conv, name: posterFull } = findCounterpart(input.conversations, input.viewerId, posterId, bountyId, input.publicNames);
  const poster = firstName(posterFull);
  const honor = !!bounty.is_for_honor;
  const takeHome = formatJobAmount(calculateHunterEarnings(bounty.amount).net);
  const submission = input.getSubmission(bountyId);
  const workspace: JobTarget = { kind: 'workspace', side: 'doing', bountyId };
  const thread: JobTarget = { kind: 'thread', side: 'doing', bountyId };

  const { stage, phase } = doingStageAndPhase(request, input);
  const look = DOING_LOOK[stage.stageKey];
  const finished = OVER.has(stage.stageKey);
  const attentionSince =
    stage.stageKey === 'reviewing'
      ? submission?.submitted_at ?? updatedAt(bounty)
      : stage.stageKey === 'deadline_passed'
        ? deadlineAt(bounty)
        : stage.stageKey === 'silent'
          ? phase?.silentSince ?? request.updated_at ?? updatedAt(bounty)
          : stage.stageKey === 'paused' || stage.stageKey === 'cancel_requested' || stage.stageKey === 'change_requested' || stage.stageKey === 'paying' || finished
          ? updatedAt(bounty)
          : request.updated_at ?? updatedAt(bounty);
  let draft: JobDraft = {
    rank: look.rank,
    status: { icon: look.icon, text: statusText(stage.headline), tone: look.tone },
    detail: cardDetail(stage),
    cta: cardCta(stage, workspace, thread, {
      label: stage.stageKey !== 'closed' && !honor ? 'See the payment' : 'See the summary',
    }),
    attentionSince,
  };

  if (!finished) draft = withUnread(draft, conv, poster, 'doing', bountyId, null, input.lastPersonMessages);

  const offered = formatJobDay(request.created_at, now);
  const chosen = formatJobDay(request.updated_at, now);
  return {
    key: `doing:${bountyId}`,
    bountyId,
    side: 'doing',
    bounty,
    lifecycle,
    stageKey: stage.stageKey,
    step: stage.step,
    stageLine: stage.view.stage,
    nextStepLabel: stage.nextAction?.label ?? null,
    rank: draft.rank,
    needsYou: draft.rank <= JOB_RANK.newMessage && !finished,
    finished,
    title: bounty.title,
    contextLine: join(posterFull, honor ? 'for honor' : `you get ${takeHome}`),
    status: draft.status,
    detail: draft.detail,
    historyLine: offered ? join(`You offered ${offered}`, chosen && `chosen ${chosen}`) : null,
    cta: draft.cta,
    counterpartName: posterFull,
    unread: conv?.unread ?? 0,
    coverUri: getBountyCoverUri(bounty.attachments_json),
    icon: getBountyCategoryIcon(bounty.category),
    attentionSince: draft.attentionSince,
    pendingOfferCount: 0,
  };
}

// ── Offers the viewer sent ────────────────────────────────────────────────

/** An offer's stage: the same jobStage call the helper's job page makes for it. */
export function offerStage(request: BountyRequestWithDetails, lifecycle: BountyLifecycleState, input: BuildMyJobsInput): HunterJobStage {
  const bounty = request.bounty;
  const posterId = String(bounty.poster_id || bounty.user_id || '');
  // Never bounties.username: a stored copy that defaults to '@user_unknown'.
  const posterFull = (posterId ? usableName(input.publicNames?.get(posterId)) : null) ?? null;
  return jobStage('hunter', {
    bounty,
    lifecycle,
    posterName: posterFull,
    requestStatus: request.status,
    requestRejectionSource: request.rejection_source ?? null,
    submission: null,
    hasDispute: false,
    now: input.now,
  });
}

function buildOffer(request: BountyRequestWithDetails, lifecycle: BountyLifecycleState, input: BuildMyJobsInput): MyOffer {
  const now = input.now ?? new Date();
  const bounty = request.bounty;
  const posterId = String(bounty.poster_id || bounty.user_id || '');
  const posterFull = (posterId ? usableName(input.publicNames?.get(posterId)) : null) ?? null;
  const sent = formatJobDay(request.created_at, now);
  const stage = offerStage(request, lifecycle, input);
  const base = {
    key: `offer:${request.id ?? bounty.id}`,
    bountyId: String(bounty.id),
    bounty,
    request,
    title: bounty.title,
    posterName: posterFull,
    amountLabel: formatJobAmount(bounty.amount, bounty.is_for_honor),
    icon: getBountyCategoryIcon(bounty.category),
    coverUri: getBountyCoverUri(bounty.attachments_json),
    stageKey: stage.stageKey,
    step: stage.step,
    statusText: statusText(stage.headline),
  };

  if (stage.stageKey === 'choosing') {
    return {
      ...base,
      status: 'waiting',
      statusIcon: 'hourglass-empty',
      detail: sentence(stage.moneyLine?.text, lifecycle.timingNote ?? null),
      subtitle: join(posterFull, sent && `sent ${sent}`),
    };
  }
  const expired =
    request.rejection_source === 'system_expiry' || request.rejection_source === 'system_poster_absent';
  return {
    ...base,
    status: 'not_going_ahead',
    statusIcon: expired ? 'schedule' : 'block',
    detail: null,
    subtitle: posterFull ?? '',
  };
}

function chosenOffer(job: MyJob): MyOffer {
  const request = { bounty: job.bounty } as BountyRequestWithDetails;
  const poster = firstName(job.counterpartName);
  return {
    key: `offer:chosen:${job.bountyId}`,
    bountyId: job.bountyId,
    bounty: job.bounty,
    request,
    status: 'chosen',
    // The live job's own stage: "chose you" is the group, the stage is the job's.
    stageKey: job.stageKey,
    step: job.step,
    title: job.title,
    posterName: job.counterpartName,
    amountLabel: formatJobAmount(job.bounty.amount, job.bounty.is_for_honor),
    statusText: `${poster ?? 'The poster'} chose you`,
    statusIcon: 'check-circle',
    detail: null,
    subtitle: job.counterpartName ?? '',
    icon: job.icon,
    coverUri: job.coverUri,
  };
}

/**
 * Every job and offer, jobs sorted by featured priority.
 *
 * A request becomes a job the viewer is doing only when they are the chosen
 * hunter (`accepted_by`); a pending application stays an offer, and anything
 * that didn't go ahead lists under "Not going ahead". Offers never compete for
 * the featured slot — they sit behind one "Your offers" row.
 */
export function buildMyJobs(input: BuildMyJobsInput): MyJobsModel {
  const hidden = input.hiddenBountyIds ?? new Set<string>();
  const jobs: MyJob[] = input.postedBounties.map((b) => buildPostedJob(b, input));
  const offers: MyOffer[] = [];
  const postedIds = new Set(jobs.map((j) => j.bountyId));
  const seen = new Set<string>();

  for (const request of input.hunterRequests) {
    const bounty = request?.bounty;
    if (!bounty) continue;
    const bountyId = String(bounty.id);
    // One entry per bounty, never the viewer's own posting, never a hidden one.
    if (seen.has(bountyId) || postedIds.has(bountyId) || hidden.has(bountyId)) continue;
    seen.add(bountyId);

    const isChosen = !!bounty.accepted_by && String(bounty.accepted_by) === String(input.viewerId);
    if (isChosen && request.status === 'accepted') {
      jobs.push(buildDoingJob(request, input));
      continue;
    }
    offers.push(buildOffer(request, input.getLifecycle(bounty, 'hunter'), input));
  }

  const sorted = sortJobs(jobs);
  // Live work also lists under "Chosen" in Your offers, so a hunter can find
  // an offer that turned into a job from the same place they sent it.
  const chosen = sorted.filter((j) => j.side === 'doing' && !j.finished).map(chosenOffer);
  return { jobs: sorted, offers: [...offers, ...chosen] };
}

/** Offers grouped as the "Your offers" list shows them. */
export function groupOffers(offers: readonly MyOffer[]): Record<MyOffer['status'], MyOffer[]> {
  return {
    waiting: offers.filter((o) => o.status === 'waiting'),
    chosen: offers.filter((o) => o.status === 'chosen'),
    not_going_ahead: offers.filter((o) => o.status === 'not_going_ahead'),
  };
}
