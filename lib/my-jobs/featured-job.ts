/**
 * Which job My Jobs features, and in what order the rest are listed.
 *
 * The rule: the most recently posted bounty first, on both sides, whether the
 * viewer posted it or is doing it. Finished jobs always come after live ones,
 * newest first too. Urgency (JOB_RANK) doesn't affect the order; a job that
 * needs the user says so on its card, its row and the "other jobs" bar.
 * A manual pick is remembered until a newer bounty arrives.
 */
import type { MyJob, MyOffer } from './types';

/** A finished job may still be featured ("just finished") for this long. */
export const FINISHED_FEATURE_WINDOW_DAYS = 7;

function time(iso: string | null | undefined, fallback: number): number {
  if (!iso) return fallback;
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? fallback : t;
}

/** When the job's bounty was posted; unknown dates count as oldest. */
function postedAt(job: MyJob): number {
  return time(job.bounty.created_at, -Infinity);
}

/** Live jobs before finished ones, then the most recently posted first. */
export function compareJobs(a: MyJob, b: MyJob): number {
  if (a.finished !== b.finished) return a.finished ? 1 : -1;
  // Compared directly (not by subtraction): Infinity - Infinity is NaN.
  const ta = postedAt(a);
  const tb = postedAt(b);
  if (ta !== tb) return ta > tb ? -1 : 1;
  return a.key.localeCompare(b.key);
}

export function sortJobs(jobs: readonly MyJob[]): MyJob[] {
  return [...jobs].sort(compareJobs);
}

/** A finished job only competes for the featured slot while it is recent. */
export function canAutoFeature(job: MyJob, now: Date = new Date()): boolean {
  if (!job.finished) return true;
  const finishedAt = time(job.attentionSince, NaN);
  if (Number.isNaN(finishedAt)) return false;
  return now.getTime() - finishedAt <= FINISHED_FEATURE_WINDOW_DAYS * 86_400_000;
}

/**
 * A job the user chose in the switcher. It holds until a bounty newer than
 * every job listed at that moment arrives, or until the picked job finishes
 * (unless it was already finished when they picked it).
 */
export interface ManualPick {
  key: string;
  /** When the newest job listed at pick time was posted (ISO). Null when unknown. */
  newestAtPick: string | null;
  finishedAtPick: boolean;
}

/**
 * A stored pick, checked. Null for anything else, including picks saved under
 * the earlier urgency rule, so those fall back to the most recent job.
 */
export function parseManualPick(value: unknown): ManualPick | null {
  if (!value || typeof value !== 'object') return null;
  const { key, newestAtPick, finishedAtPick } = value as Partial<ManualPick>;
  if (typeof key !== 'string') return null;
  if (newestAtPick !== null && typeof newestAtPick !== 'string') return null;
  return { key, newestAtPick, finishedAtPick: finishedAtPick === true };
}

export function createManualPick(jobs: readonly MyJob[], key: string): ManualPick | null {
  const picked = jobs.find((j) => j.key === key);
  if (!picked) return null;
  const newest = Math.max(...jobs.map(postedAt));
  return {
    key,
    newestAtPick: Number.isFinite(newest) ? new Date(newest).toISOString() : null,
    finishedAtPick: picked.finished,
  };
}

function pickHolds(jobs: readonly MyJob[], picked: MyJob, pick: ManualPick): boolean {
  if (picked.finished && !pick.finishedAtPick) return false;
  const newestAtPick = time(pick.newestAtPick, -Infinity);
  return !jobs.some((j) => j.key !== picked.key && !j.finished && postedAt(j) > newestAtPick);
}

export interface FeaturedSelection {
  job: MyJob;
  /** `manual` when the user's own pick is showing. */
  reason: 'auto' | 'manual';
}

/**
 * The job to feature. `jobs` must already be sorted with {@link sortJobs}.
 * Returns null when nothing qualifies (no jobs, or only old finished ones).
 */
export function pickFeaturedJob(
  jobs: readonly MyJob[],
  manualPick: ManualPick | null | undefined,
  now: Date = new Date()
): FeaturedSelection | null {
  if (manualPick) {
    const picked = jobs.find((j) => j.key === manualPick.key);
    if (picked && pickHolds(jobs, picked, manualPick)) return { job: picked, reason: 'manual' };
  }
  const auto = jobs.find((j) => canAutoFeature(j, now));
  return auto ? { job: auto, reason: 'auto' } : null;
}

/** The most recent job on one side, for links that ask for a side (e.g. new-offer notifications). */
export function bestJobOnSide(jobs: readonly MyJob[], side: MyJob['side']): MyJob | null {
  return jobs.find((j) => j.side === side) ?? null;
}

/**
 * Side labels ("You posted this" / "You're doing this") appear only when the
 * account has jobs on both sides, so poster-only and hunter-only accounts see
 * an uncluttered card.
 */
export function shouldShowSideLabels(jobs: readonly MyJob[], offers: readonly MyOffer[] = []): boolean {
  const posted = jobs.some((j) => j.side === 'posted');
  const working = jobs.some((j) => j.side === 'doing') || offers.length > 0;
  return posted && working;
}
