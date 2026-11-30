/**
 * Home's "Your jobs" (components/home/your-jobs-section.tsx): which of the
 * viewer's jobs Home lists, in what order, and the two lines each row says.
 *
 * The jobs are My Jobs' (lib/my-jobs/build-my-jobs.ts), loaded by the same
 * hook, so a row's stage is the job page's jobStage answer and nothing here
 * decides one. Home only picks and orders:
 *
 *   1. Needs you: the viewer has the next move (My Jobs' needsYou).
 *   2. Waiting on someone else: under way, nothing asked of the viewer.
 *   3. Finished or closed in the last 7 days. Older ones stay in My Jobs.
 *
 * Within a group, My Jobs' own order (most urgent, then longest waiting).
 * Offers the viewer sent aren't jobs yet; they stay behind My Jobs' "Your offers".
 *
 * Pure: no React, no fetching.
 */
import { JOB_RANK, type MyJob } from './types';

export const HOME_FINISHED_WITHIN_DAYS = 7;

export type HomeJobGroup = 'needs_you' | 'waiting' | 'finished';

export const HOME_YOUR_JOBS_COPY = {
  heading: 'Your jobs',
  seeAll: 'See all in My Jobs',
  loading: 'Loading your jobs…',
  loadFailed: "We couldn't load your jobs just now. Nothing about them has changed.",
  tryAgain: 'Try again',
  stale: "Couldn't refresh just now. Pull down to try again.",
  /** Before the job page's next step: "Next: Review the completed work". */
  next: (label: string) => `Next: ${label}`,
  groups: {
    needs_you: 'Needs you',
    waiting: 'Waiting on someone else',
    // "Closed" too: a cancelled job is over, but it didn't finish.
    finished: `Finished or closed in the last ${HOME_FINISHED_WITHIN_DAYS} days`,
  } satisfies Record<HomeJobGroup, string>,
} as const;

export interface HomeJobRow {
  key: string;
  job: MyJob;
  group: HomeJobGroup;
  /** The job page's step line, word for word. */
  stepLine: string;
  /**
   * The next-action line. Needs you: the job page's next step ("Next: Review
   * the completed work"), or the message to answer. Otherwise: what's
   * happening, in the job page's headline words ("Ana is working on your job").
   */
  nextLine: string;
}

/** When a finished job ended: the job row's completion time, else when it last changed. */
function finishedAt(job: MyJob): string | null {
  const b = job.bounty as MyJob['bounty'] & { completed_at?: string | null; updated_at?: string | null };
  return b.completed_at || b.updated_at || null;
}

function finishedRecently(job: MyJob, now: Date): boolean {
  const at = finishedAt(job);
  if (!at) return false;
  const t = new Date(at).getTime();
  if (!Number.isFinite(t)) return false;
  return now.getTime() - t <= HOME_FINISHED_WITHIN_DAYS * 24 * 3_600_000;
}

function groupOf(job: MyJob, now: Date): HomeJobGroup | null {
  if (job.finished) return finishedRecently(job, now) ? 'finished' : null;
  return job.needsYou ? 'needs_you' : 'waiting';
}

/**
 * "Next: …" only when the viewer has the move. A new message names who
 * wrote (the card's own line); a stage whose step a row can't take ("Open
 * the job") says what's happening instead.
 */
function nextLineFor(job: MyJob, group: HomeJobGroup): string {
  if (group !== 'needs_you') return job.status.text;
  // build-my-jobs' withUnread: the job's rank became "new message".
  if (job.rank === JOB_RANK.newMessage && job.unread > 0) return job.status.text;
  return job.nextStepLabel ? HOME_YOUR_JOBS_COPY.next(job.nextStepLabel) : job.status.text;
}

const ORDER: Record<HomeJobGroup, number> = { needs_you: 0, waiting: 1, finished: 2 };

export function homeYourJobs(jobs: readonly MyJob[], now: Date = new Date()): HomeJobRow[] {
  const rows: HomeJobRow[] = [];
  jobs.forEach((job) => {
    const group = groupOf(job, now);
    if (!group) return;
    rows.push({ key: job.key, job, group, stepLine: job.stageLine, nextLine: nextLineFor(job, group) });
  });
  // Stable: Array.prototype.sort keeps My Jobs' order inside a group.
  return rows.sort((a, b) => ORDER[a.group] - ORDER[b.group]);
}
