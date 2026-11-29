/**
 * Which of a pair's conversations speak for one job's hired / working / silent
 * stage (Whole-Job Test 2026-11-24: a helper's message about job B must not
 * make job A look "working").
 */
import {
  countLiveJobs,
  isLiveJob,
  isUntaggedThread,
  messagesThatCountForJob,
  threadsThatCountForJob,
  type PairJob,
} from '../../../lib/messaging/pair-job-threads';
import { lastPersonMessageAt, resolveHiredPhase } from '../../../lib/utils/hired-phase';

const POSTER = 'lee';
const HELPER = 'ray';
const HIRED = '2026-11-20T10:00:00Z';
const NOW = new Date('2026-11-20T14:00:00Z');

const job = (bountyId: string, over: Partial<PairJob> = {}): PairJob => ({
  bountyId,
  title: bountyId,
  status: 'in_progress',
  acceptedBy: HELPER,
  posterId: POSTER,
  createdAt: '2026-11-19T00:00:00Z',
  ...over,
});

const threads = [
  { id: 'thread-a', bountyId: 'job-a' },
  { id: 'thread-b', bountyId: 'job-b' },
  { id: 'old-dm', bountyId: null },
];

const msg = (conversationId: string, createdAt: string, senderId = HELPER) => ({
  conversationId,
  createdAt,
  senderId,
  text: 'On it',
  messageType: 'text',
});

function phaseFor(bountyId: string, messages: ReturnType<typeof msg>[], liveJobs: number | null) {
  const counted = threadsThatCountForJob(threads, bountyId, liveJobs);
  const mine = messagesThatCountForJob(messages, counted, HIRED);
  return resolveHiredPhase({
    hiredAt: HIRED,
    helperLastMessageAt: lastPersonMessageAt(mine, HELPER),
    thresholdHours: 48,
    now: NOW,
  })?.phase;
}

describe('isLiveJob', () => {
  it('is hired and not over', () => {
    expect(isLiveJob(job('a'))).toBe(true);
    expect(isLiveJob(job('a', { acceptedBy: null }))).toBe(false);
    for (const status of ['completed', 'cancelled', 'archived', 'deleted']) {
      expect(isLiveJob(job('a', { status }))).toBe(false);
    }
  });

  it('only counts for the pair when the chosen helper is one of them', () => {
    expect(isLiveJob(job('a', { acceptedBy: 'someone-else' }), [POSTER, HELPER])).toBe(false);
    expect(isLiveJob(job('a'), [POSTER, HELPER])).toBe(true);
  });

  it('an unknown status is not claimed as live', () => {
    expect(isLiveJob(job('a', { status: null }))).toBe(false);
  });
});

describe('isUntaggedThread', () => {
  it('treats null, empty and the "undefined" string as no job', () => {
    expect(isUntaggedThread({ id: 'x', bountyId: null })).toBe(true);
    expect(isUntaggedThread({ id: 'x' })).toBe(true);
    expect(isUntaggedThread({ id: 'x', bountyId: 'undefined' })).toBe(true);
    expect(isUntaggedThread({ id: 'x', bountyId: 'job-a' })).toBe(false);
  });
});

describe('a message about job B never makes job A "working"', () => {
  it('job A stays "hired" when the only message since the hire is in job B’s thread', () => {
    const messages = [msg('thread-b', '2026-11-20T11:00:00Z')];
    expect(phaseFor('job-a', messages, 2)).toBe('hired');
    // ...while job B itself is working.
    expect(phaseFor('job-b', messages, 2)).toBe('working');
  });

  it('with two live jobs, an untagged message counts for neither', () => {
    const messages = [msg('old-dm', '2026-11-20T11:00:00Z')];
    expect(phaseFor('job-a', messages, 2)).toBe('hired');
    expect(phaseFor('job-b', messages, 2)).toBe('hired');
  });

  it('an unknown live count counts no untagged message (claims less, never more)', () => {
    expect(phaseFor('job-a', [msg('old-dm', '2026-11-20T11:00:00Z')], null)).toBe('hired');
  });
});

describe('the single-live-job case still counts an untagged message from an old app', () => {
  it('counts it when this is the pair’s only live job', () => {
    expect(phaseFor('job-a', [msg('old-dm', '2026-11-20T11:00:00Z')], 1)).toBe('working');
  });

  it('but only messages sent after the hire', () => {
    const counted = threadsThatCountForJob(threads, 'job-a', 1);
    const before = msg('old-dm', '2026-11-19T09:00:00Z');
    const after = msg('old-dm', '2026-11-20T11:00:00Z');
    expect(messagesThatCountForJob([before, after], counted, HIRED)).toEqual([after]);
    // No hire time: an untagged message can't be placed, so none counts.
    expect(messagesThatCountForJob([before, after], counted, null)).toEqual([]);
  });

  it('this job’s own thread always counts, whatever the hire time', () => {
    const counted = threadsThatCountForJob(threads, 'job-a', 2);
    const early = msg('thread-a', '2026-11-19T09:00:00Z');
    expect(messagesThatCountForJob([early], counted, HIRED)).toEqual([early]);
  });
});

describe('countLiveJobs', () => {
  it('counts the pair’s live jobs once each', () => {
    const jobs = [job('a'), job('b'), job('c', { status: 'completed' }), job('d', { acceptedBy: null })];
    expect(countLiveJobs(jobs, [POSTER, HELPER])).toBe(2);
    expect(countLiveJobs(jobs, [POSTER, HELPER], ['a', 'z'])).toBe(3);
  });
});
