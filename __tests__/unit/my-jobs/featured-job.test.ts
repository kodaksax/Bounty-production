/**
 * The featured-job rule: most recently posted first, live before finished, the
 * finished window, and manual picks that hold until a newer bounty arrives.
 */
import {
  bestJobOnSide,
  canAutoFeature,
  createManualPick,
  parseManualPick,
  pickFeaturedJob,
  shouldShowSideLabels,
  sortJobs,
} from '../../../lib/my-jobs/featured-job';
import type { JobRank, MyJob, MyOffer } from '../../../lib/my-jobs/types';
import { JOB_RANK } from '../../../lib/my-jobs/types';

const NOW = new Date('2026-11-21T12:00:00Z');

function job(key: string, rank: JobRank, over: Partial<MyJob> = {}, postedAt: string | null = '2026-11-15T00:00:00Z'): MyJob {
  return {
    key,
    bountyId: key,
    bounty: { id: key, created_at: postedAt },
    side: 'posted',
    rank,
    finished: rank === JOB_RANK.finished,
    needsYou: rank <= JOB_RANK.newMessage,
    attentionSince: '2026-11-20T00:00:00Z',
    ...over,
  } as MyJob;
}

/** A job posted on the given day of November 2026. */
function posted(key: string, day: number, rank: JobRank = JOB_RANK.waiting, over: Partial<MyJob> = {}): MyJob {
  return job(key, rank, over, `2026-11-${String(day).padStart(2, '0')}T00:00:00Z`);
}

const keys = (jobs: MyJob[]) => jobs.map((j) => j.key);

describe('sortJobs', () => {
  it('puts the most recently posted first, however urgent the others are', () => {
    const jobs = sortJobs([
      posted('problem', 10, JOB_RANK.problem),
      posted('newest', 20, JOB_RANK.waiting),
      posted('offers', 15, JOB_RANK.newOffers),
    ]);
    expect(keys(jobs)).toEqual(['newest', 'offers', 'problem']);
  });

  it('orders posted and doing jobs together', () => {
    const jobs = sortJobs([
      posted('mine-old', 10),
      posted('doing', 18, JOB_RANK.working, { side: 'doing' }),
      posted('mine-new', 19),
    ]);
    expect(keys(jobs)).toEqual(['mine-new', 'doing', 'mine-old']);
  });

  it('lists finished jobs after live ones, newest first', () => {
    const jobs = sortJobs([
      posted('done-old', 12, JOB_RANK.finished),
      posted('done-new', 20, JOB_RANK.finished),
      posted('live', 1),
    ]);
    expect(keys(jobs)).toEqual(['live', 'done-new', 'done-old']);
  });

  it('puts an unknown date last, whatever the keys', () => {
    const jobs = sortJobs([job('a-unknown', JOB_RANK.waiting, {}, null), posted('z-dated', 2)]);
    expect(keys(jobs)).toEqual(['z-dated', 'a-unknown']);
  });
});

describe('canAutoFeature', () => {
  it('features a finished job only for 7 days', () => {
    expect(canAutoFeature(job('a', JOB_RANK.finished, { attentionSince: '2026-11-16T00:00:00Z' }), NOW)).toBe(true);
    expect(canAutoFeature(job('b', JOB_RANK.finished, { attentionSince: '2026-11-01T00:00:00Z' }), NOW)).toBe(false);
    expect(canAutoFeature(job('c', JOB_RANK.waiting), NOW)).toBe(true);
  });
});

describe('pickFeaturedJob', () => {
  const garage = posted('garage', 18, JOB_RANK.newOffers);
  const door = posted('door', 12, JOB_RANK.newMessage);
  const leaves = posted('leaves', 19);
  const jobs = sortJobs([door, garage, leaves]);

  it('features the most recently posted job automatically', () => {
    expect(pickFeaturedJob(jobs, null, NOW)).toEqual({ job: leaves, reason: 'auto' });
  });

  it('keeps a manual pick over a newer job that was already listed', () => {
    const pick = createManualPick(jobs, 'door');
    expect(pick).toEqual({ key: 'door', newestAtPick: '2026-11-19T00:00:00.000Z', finishedAtPick: false });
    expect(pickFeaturedJob(jobs, pick, NOW)).toEqual({ job: door, reason: 'manual' });
  });

  it('a bounty posted after the pick takes over', () => {
    const pick = createManualPick(jobs, 'door');
    const tv = posted('tv', 20);
    expect(pickFeaturedJob(sortJobs([...jobs, tv]), pick, NOW)).toEqual({ job: tv, reason: 'auto' });
  });

  it('another job becoming urgent does not', () => {
    const pick = createManualPick(jobs, 'door');
    const escalated = sortJobs([leaves, door, posted('garage', 18, JOB_RANK.problem)]);
    expect(pickFeaturedJob(escalated, pick, NOW)).toEqual({ job: door, reason: 'manual' });
  });

  it('lets go when the picked job finishes, but a finished job can be picked', () => {
    const finishedDoor = posted('door', 12, JOB_RANK.finished);
    const after = sortJobs([leaves, garage, finishedDoor]);
    expect(pickFeaturedJob(after, createManualPick(jobs, 'door'), NOW)?.job.key).toBe('leaves');
    expect(pickFeaturedJob(after, createManualPick(after, 'door'), NOW)).toEqual({ job: finishedDoor, reason: 'manual' });
  });

  it('reads back a stored pick, and drops ones saved under the urgency rule', () => {
    const pick = createManualPick(jobs, 'door');
    expect(parseManualPick(JSON.parse(JSON.stringify(pick)))).toEqual(pick);
    expect(parseManualPick({ key: 'door', outranking: ['garage:3'], bestRankAtPick: 3 })).toBeNull();
    expect(parseManualPick(null)).toBeNull();
  });

  it('falls back to the automatic choice when the pick is gone', () => {
    expect(pickFeaturedJob(jobs, { key: 'deleted', newestAtPick: null, finishedAtPick: false }, NOW)?.reason).toBe('auto');
  });

  it('returns null when only old finished jobs remain', () => {
    expect(pickFeaturedJob([job('old', JOB_RANK.finished, { attentionSince: '2026-09-01T00:00:00Z' })], null, NOW)).toBeNull();
  });

  it('createManualPick returns null for an unknown job', () => {
    expect(createManualPick(jobs, 'nope')).toBeNull();
  });
});

describe('bestJobOnSide / shouldShowSideLabels', () => {
  const posted = job('p', JOB_RANK.waiting, { side: 'posted' });
  const doing = job('d', JOB_RANK.working, { side: 'doing' });

  it('finds the first job on a side', () => {
    expect(bestJobOnSide([posted, doing], 'doing')).toBe(doing);
    expect(bestJobOnSide([posted], 'doing')).toBeNull();
  });

  it('shows side labels only with jobs on both sides', () => {
    expect(shouldShowSideLabels([posted])).toBe(false);
    expect(shouldShowSideLabels([doing])).toBe(false);
    expect(shouldShowSideLabels([posted, doing])).toBe(true);
    expect(shouldShowSideLabels([posted], [{ key: 'o' } as MyOffer])).toBe(true);
  });
});
