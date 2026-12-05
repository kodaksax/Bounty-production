/**
 * One poster and one helper can share several jobs, and every job has its own
 * conversation (conversations.bounty_id, created by fn_bounty_thread_id when
 * the helper makes an offer). Older app versions also left 1:1 conversations
 * with no job on them ("untagged"), and a job whose row was deleted leaves its
 * thread untagged too (the foreign key is ON DELETE SET NULL).
 *
 * This module answers two questions the same way everywhere:
 *   - Is a job "live" between the two of them (hired, not finished or
 *     cancelled)?
 *   - Which of the pair's conversations speak for ONE job's hired / working /
 *     silent stage?
 *
 * Pure, so it is tested without React or a network
 * (__tests__/unit/messaging/pair-job-threads.test.ts).
 */

/** Statuses after which a job is over (My Jobs' PAST_STATUSES). */
export const CLOSED_JOB_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'archived', 'deleted']);

/** What the pair rules need to know about one job. */
export interface PairJob {
  bountyId: string;
  title: string | null;
  status: string | null;
  /** bounties.accepted_by: the helper who was chosen, or null before a hire. */
  acceptedBy: string | null;
  /** COALESCE(poster_id, user_id). */
  posterId: string | null;
  createdAt: string | null;
}

/** Not finished, cancelled, archived or deleted. An unknown status is not claimed as open. */
export function isOpenJob(job: Pick<PairJob, 'status'>): boolean {
  return !!job.status && !CLOSED_JOB_STATUSES.has(String(job.status));
}

/**
 * Hired (someone was chosen) and not over. With `pair`, the chosen helper must
 * be one of the two people, so a job one of them posted and gave to a third
 * person never counts as theirs together.
 */
export function isLiveJob(job: Pick<PairJob, 'status' | 'acceptedBy'>, pair?: readonly [string, string]): boolean {
  if (!job.acceptedBy || !isOpenJob(job)) return false;
  return pair ? pair.map(String).includes(String(job.acceptedBy)) : true;
}

interface ThreadLike {
  id: string;
  bountyId?: string | null;
}

/** A conversation with no job on it. */
export function isUntaggedThread(thread: ThreadLike): boolean {
  const id = thread.bountyId;
  return id === null || id === undefined || String(id).trim() === '' || String(id) === 'undefined';
}

/**
 * The conversations whose messages count for `bountyId`'s stage:
 *   - this job's own thread, always;
 *   - threads with no job on them, ONLY when the pair has exactly one live
 *     job (then an untagged message from an old app can only be about it);
 *   - never another job's thread, so a message about job B can't make job A
 *     look "working".
 *
 * `liveJobCount` null (unknown) counts no untagged thread: that claims less,
 * never more. Callers bound untagged messages by the hire time
 * (`untaggedSince` in messagesThatCountForJob, or resolveHiredPhase's own
 * hire bound for per-thread summaries).
 */
export function threadsThatCountForJob<T extends ThreadLike>(
  pairThreads: readonly T[],
  bountyId: string,
  liveJobCount: number | null
): { tagged: T[]; untagged: T[] } {
  const tagged = pairThreads.filter((t) => !isUntaggedThread(t) && String(t.bountyId) === String(bountyId));
  const untagged = liveJobCount === 1 ? pairThreads.filter(isUntaggedThread) : [];
  return { tagged, untagged };
}

interface MessageLike {
  conversationId?: string | null;
  createdAt: string;
}

/**
 * The messages that count for one job: everything in its own thread, plus
 * messages in the counted untagged threads sent at or after the hire. With no
 * hire time an untagged message can't be placed, so none counts.
 */
export function messagesThatCountForJob<M extends MessageLike>(
  messages: readonly M[],
  counted: { tagged: readonly ThreadLike[]; untagged: readonly ThreadLike[] },
  untaggedSince: string | null | undefined
): M[] {
  const tagged = new Set(counted.tagged.map((t) => String(t.id)));
  const untagged = new Set(counted.untagged.map((t) => String(t.id)));
  const since = untaggedSince ? Date.parse(untaggedSince) : NaN;
  return messages.filter((m) => {
    const conv = m.conversationId ? String(m.conversationId) : '';
    if (tagged.has(conv)) return true;
    if (!untagged.has(conv) || Number.isNaN(since)) return false;
    const at = Date.parse(m.createdAt);
    return !Number.isNaN(at) && at >= since;
  });
}

/**
 * How many live jobs the two share, from what is known about the jobs on
 * their tagged threads, plus `alsoLive` (a job known to be live from its own
 * record, which may predate job threads).
 */
export function countLiveJobs(
  jobs: readonly PairJob[],
  pair: readonly [string, string],
  alsoLive: readonly string[] = []
): number {
  const ids = new Set(alsoLive.map(String));
  for (const job of jobs) if (isLiveJob(job, pair)) ids.add(String(job.bountyId));
  return ids.size;
}
