/**
 * The combined Chat view (app/tabs/messenger/user/[userId].tsx) shows every
 * conversation the viewer has with one person. Each job has its own thread,
 * so a message typed there has to go to the job it is about, never to
 * whichever thread happened to change last (the Whole-Job Test found a
 * helper's "I fixed the tap" filed under the poster's dry-cleaning job).
 *
 * Counting LIVE jobs with that person (hired, not finished or cancelled):
 *   0 live  send to the most recent job's thread, shown as "About: [job]".
 *   1 live  send to its thread, shown as "About: [job]".
 *   2+ live no default: the first send asks "Which job is this about?". The
 *           choice sticks for the visit; the chip changes it.
 * With no job threads at all (two people who only ever messaged directly),
 * messages go to their oldest direct conversation, with no job named.
 *
 * Pure, so every case is tested without React
 * (__tests__/unit/messaging/job-chat-target.test.ts).
 */
import { JOB_CHAT_COPY } from '../utils/job-chat-copy';
import { isLiveJob, isUntaggedThread, type PairJob } from './pair-job-threads';

/** A job thread in the combined view. */
export interface JobChatThread {
  conversationId: string;
  bountyId: string;
  title: string;
  live: boolean;
  /** When the job was posted: "most recent job" means the newest one. */
  jobCreatedAt: string | null;
}

/** A conversation with no job on it. */
export interface PlainChatThread {
  conversationId: string;
  createdAt: string | null;
}

export type ChatSendTarget =
  | { mode: 'fixed'; conversationId: string; job: JobChatThread | null }
  | { mode: 'ask'; options: JobChatThread[] }
  | { mode: 'none' };

function time(iso: string | null | undefined): number {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? -Infinity : t;
}

/** Live jobs first, then newest first; ties keep a stable order by id. */
export function orderJobThreads(jobs: readonly JobChatThread[]): JobChatThread[] {
  return [...jobs].sort((a, b) => {
    if (a.live !== b.live) return a.live ? -1 : 1;
    const d = time(b.jobCreatedAt) - time(a.jobCreatedAt);
    return d !== 0 ? d : a.conversationId.localeCompare(b.conversationId);
  });
}

/**
 * The jobs the picker offers. With two or more live jobs, the question is
 * which of those; otherwise any job they share (live first, newest first),
 * so the chip can move a message to an older job ("thanks again!").
 */
export function pickerOptions(jobs: readonly JobChatThread[]): JobChatThread[] {
  const ordered = orderJobThreads(jobs);
  const live = ordered.filter((j) => j.live);
  return live.length >= 2 ? live : ordered;
}

/**
 * Where the next message goes. `chosenConversationId` is the viewer's pick
 * this visit (from the "Which job?" question or the chip); it wins while it
 * is still one of the pair's threads.
 */
export function resolveChatSendTarget(args: {
  jobs: readonly JobChatThread[];
  plain: readonly PlainChatThread[];
  chosenConversationId?: string | null;
}): ChatSendTarget {
  const { jobs, plain, chosenConversationId } = args;
  if (chosenConversationId) {
    const job = jobs.find((j) => j.conversationId === chosenConversationId);
    if (job) return { mode: 'fixed', conversationId: job.conversationId, job };
    if (plain.some((p) => p.conversationId === chosenConversationId)) {
      return { mode: 'fixed', conversationId: chosenConversationId, job: null };
    }
  }
  const ordered = orderJobThreads(jobs);
  const live = ordered.filter((j) => j.live);
  if (live.length >= 2) return { mode: 'ask', options: live };
  if (ordered.length > 0) return { mode: 'fixed', conversationId: ordered[0].conversationId, job: ordered[0] };
  if (plain.length > 0) {
    const oldest = [...plain].sort(
      (a, b) => time(a.createdAt) - time(b.createdAt) || a.conversationId.localeCompare(b.conversationId)
    )[0];
    return { mode: 'fixed', conversationId: oldest.conversationId, job: null };
  }
  return { mode: 'none' };
}

/** What a message in the combined view is about: a job's title, or null (no job). */
export type MessageJobKey = { kind: 'job'; title: string; bountyId: string } | { kind: 'none' };

/**
 * Where the "About: [job]" labels go in the combined view, oldest first: on
 * the first message and wherever the job changes from the message before. A
 * pair with no job threads gets no labels at all. Returns message id → label.
 */
export function jobLabelBreaks<M extends { id: string; conversationId?: string | null }>(
  messagesOldestFirst: readonly M[],
  jobs: readonly JobChatThread[]
): Map<string, MessageJobKey> {
  const out = new Map<string, MessageJobKey>();
  if (jobs.length === 0) return out;
  const byConv = new Map(jobs.map((j) => [j.conversationId, j] as const));
  let prev: string | null = null;
  for (const m of messagesOldestFirst) {
    const job = m.conversationId ? byConv.get(String(m.conversationId)) : undefined;
    const key = job ? `job:${job.bountyId}` : 'none';
    if (key !== prev) {
      out.set(m.id, job ? { kind: 'job', title: job.title, bountyId: job.bountyId } : { kind: 'none' });
      prev = key;
    }
  }
  return out;
}

/**
 * The "About: [job]" breaks worth drawing in the list (#1217). When the whole
 * thread is about one job and the composer chip already names that job, the
 * single break at the top only repeats it, so none is drawn. Breaks stay as
 * soon as the thread moves between jobs, or when the chip names another job
 * (or none): then they are the only place the list says which job a message
 * was about.
 */
export function visibleJobLabelBreaks(
  breaks: ReadonlyMap<string, MessageJobKey>,
  chipBountyId: string | null | undefined
): ReadonlyMap<string, MessageJobKey> {
  if (breaks.size !== 1 || !chipBountyId) return breaks;
  const [only] = breaks.values();
  return only.kind === 'job' && only.bountyId === String(chipBountyId) ? new Map() : breaks;
}

/**
 * The combined view's job threads from the pair's conversations and the jobs
 * behind them. A job with two threads keeps its oldest one, the thread
 * fn_bounty_thread_id returns. A thread whose job can't be read is shown
 * untitled and never counted live.
 */
export function buildJobChatThreads(
  threads: readonly { id: string; bountyId?: string | null; createdAt?: string | null }[],
  jobs: readonly PairJob[],
  pair: readonly [string, string]
): JobChatThread[] {
  const byJob = new Map(jobs.map((j) => [String(j.bountyId), j] as const));
  const oldestFirst = [...threads]
    .filter((t) => !isUntaggedThread(t))
    .sort((a, b) => time(a.createdAt) - time(b.createdAt) || a.id.localeCompare(b.id));
  const seen = new Set<string>();
  const out: JobChatThread[] = [];
  for (const t of oldestFirst) {
    const bountyId = String(t.bountyId);
    if (seen.has(bountyId)) continue;
    seen.add(bountyId);
    const job = byJob.get(bountyId);
    out.push({
      conversationId: t.id,
      bountyId,
      title: job?.title ?? JOB_CHAT_COPY.untitledJob,
      live: job ? isLiveJob(job, pair) : false,
      jobCreatedAt: job?.createdAt ?? t.createdAt ?? null,
    });
  }
  return out;
}

/** Splits the pair's conversations into job threads and plain ones. */
export function splitPairThreads<T extends { id: string; bountyId?: string | null; createdAt?: string | null }>(
  threads: readonly T[]
): { tagged: T[]; plain: PlainChatThread[] } {
  const tagged: T[] = [];
  const plain: PlainChatThread[] = [];
  for (const t of threads) {
    if (isUntaggedThread(t)) plain.push({ conversationId: t.id, createdAt: t.createdAt ?? null });
    else tagged.push(t);
  }
  return { tagged, plain };
}
