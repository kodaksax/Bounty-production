/**
 * Where a message typed in the combined Chat view goes. Never "whichever
 * thread was updated last" (Whole-Job Test 2026-11-24: "I fixed the tap"
 * landed in the dry-cleaning job's thread).
 */
import {
  buildJobChatThreads,
  jobLabelBreaks,
  pickerOptions,
  visibleJobLabelBreaks,
  resolveChatSendTarget,
  splitPairThreads,
  type JobChatThread,
} from '../../../lib/messaging/job-chat-target';
import type { PairJob } from '../../../lib/messaging/pair-job-threads';

const thread = (conversationId: string, title: string, live: boolean, jobCreatedAt: string): JobChatThread => ({
  conversationId,
  bountyId: `job-${conversationId}`,
  title,
  live,
  jobCreatedAt,
});

const TAP = thread('tap', 'Fix a dripping kitchen tap', true, '2026-11-24T10:00:00Z');
const DRY = thread('dry', 'Pick up my dry cleaning', true, '2026-11-24T11:00:00Z');
const OLD = thread('old', 'Rake leaves', false, '2026-10-01T10:00:00Z');
const NEWER_DONE = thread('done', 'Clear the gutters', false, '2026-11-10T10:00:00Z');

describe('resolveChatSendTarget', () => {
  it('0 live jobs: the most recent job, named', () => {
    const t = resolveChatSendTarget({ jobs: [OLD, NEWER_DONE], plain: [] });
    expect(t).toEqual({ mode: 'fixed', conversationId: 'done', job: NEWER_DONE });
  });

  it('1 live job: its thread, even when an older finished job is newer elsewhere', () => {
    const t = resolveChatSendTarget({ jobs: [NEWER_DONE, TAP, OLD], plain: [] });
    expect(t).toEqual({ mode: 'fixed', conversationId: 'tap', job: TAP });
  });

  it('2+ live jobs: no default, asks between the live ones', () => {
    const t = resolveChatSendTarget({ jobs: [TAP, OLD, DRY], plain: [] });
    expect(t.mode).toBe('ask');
    if (t.mode === 'ask') expect(t.options.map((o) => o.conversationId)).toEqual(['dry', 'tap']);
  });

  it('the viewer’s choice sticks once made', () => {
    const t = resolveChatSendTarget({ jobs: [TAP, DRY], plain: [], chosenConversationId: 'tap' });
    expect(t).toEqual({ mode: 'fixed', conversationId: 'tap', job: TAP });
  });

  it('a choice that is no longer one of their threads is ignored', () => {
    expect(resolveChatSendTarget({ jobs: [TAP, DRY], plain: [], chosenConversationId: 'gone' }).mode).toBe('ask');
  });

  it('no jobs at all: their oldest direct conversation, with no job named', () => {
    const t = resolveChatSendTarget({
      jobs: [],
      plain: [
        { conversationId: 'newer', createdAt: '2026-11-20T00:00:00Z' },
        { conversationId: 'oldest', createdAt: '2026-01-01T00:00:00Z' },
      ],
    });
    expect(t).toEqual({ mode: 'fixed', conversationId: 'oldest', job: null });
  });

  it('nothing at all: none (the route creates the conversation)', () => {
    expect(resolveChatSendTarget({ jobs: [], plain: [] })).toEqual({ mode: 'none' });
  });

  it('never picks a job thread just because it was updated last', () => {
    // The dry-cleaning thread is the newest activity, but with two live jobs
    // nothing is chosen for the viewer.
    expect(resolveChatSendTarget({ jobs: [DRY, TAP], plain: [] }).mode).toBe('ask');
  });
});

describe('pickerOptions', () => {
  it('2+ live: only the live jobs', () => {
    expect(pickerOptions([OLD, TAP, DRY]).map((o) => o.conversationId)).toEqual(['dry', 'tap']);
  });
  it('otherwise every job, live first then newest', () => {
    expect(pickerOptions([OLD, NEWER_DONE, TAP]).map((o) => o.conversationId)).toEqual(['tap', 'done', 'old']);
  });
});

describe('jobLabelBreaks', () => {
  const m = (id: string, conversationId: string | null) => ({ id, conversationId });

  it('labels the first message and every change of job', () => {
    const labels = jobLabelBreaks(
      [m('1', 'tap'), m('2', 'tap'), m('3', 'dry'), m('4', 'plain'), m('5', 'tap')],
      [TAP, DRY]
    );
    expect([...labels.keys()]).toEqual(['1', '3', '4', '5']);
    expect(labels.get('1')).toEqual({ kind: 'job', title: TAP.title, bountyId: TAP.bountyId });
    expect(labels.get('4')).toEqual({ kind: 'none' });
  });

  it('no job threads: no labels', () => {
    expect(jobLabelBreaks([m('1', 'plain')], []).size).toBe(0);
  });
});

describe('buildJobChatThreads', () => {
  const jobs: PairJob[] = [
    { bountyId: 'b1', title: 'Fix a dripping kitchen tap', status: 'in_progress', acceptedBy: 'ray', posterId: 'lee', createdAt: '2026-11-24T10:00:00Z' },
    { bountyId: 'b2', title: 'Old errand', status: 'completed', acceptedBy: 'ray', posterId: 'lee', createdAt: '2026-10-01T10:00:00Z' },
    { bountyId: 'b3', title: 'Someone else’s', status: 'in_progress', acceptedBy: 'zed', posterId: 'lee', createdAt: '2026-11-01T10:00:00Z' },
  ];

  it('marks live jobs for this pair only, and keeps a job’s oldest thread', () => {
    const out = buildJobChatThreads(
      [
        { id: 't1-dup', bountyId: 'b1', createdAt: '2026-11-25T00:00:00Z' },
        { id: 't1', bountyId: 'b1', createdAt: '2026-11-24T10:00:00Z' },
        { id: 't2', bountyId: 'b2', createdAt: '2026-10-01T10:00:00Z' },
        { id: 't3', bountyId: 'b3', createdAt: '2026-11-01T10:00:00Z' },
        { id: 'dm', bountyId: null, createdAt: '2026-01-01T00:00:00Z' },
      ],
      jobs,
      ['lee', 'ray']
    );
    expect(out.map((t) => [t.conversationId, t.live])).toEqual([
      ['t2', false],
      ['t3', false],
      ['t1', true],
    ]);
  });

  it('a job whose record can’t be read is untitled and never live', () => {
    const [t] = buildJobChatThreads([{ id: 't9', bountyId: 'b9', createdAt: null }], [], ['lee', 'ray']);
    expect(t.live).toBe(false);
    expect(t.title).toBe('Untitled job');
  });
});

describe('splitPairThreads', () => {
  it('separates job threads from plain ones', () => {
    const { tagged, plain } = splitPairThreads([
      { id: 'a', bountyId: 'b1', createdAt: null },
      { id: 'b', bountyId: null, createdAt: '2026-01-01T00:00:00Z' },
    ]);
    expect(tagged.map((t) => t.id)).toEqual(['a']);
    expect(plain).toEqual([{ conversationId: 'b', createdAt: '2026-01-01T00:00:00Z' }]);
  });
});

describe('visibleJobLabelBreaks (#1217)', () => {
  const job = (bountyId: string) => ({ kind: 'job' as const, title: bountyId, bountyId });
  const one = new Map([['m1', job('tap')]]);

  it('drops the lone label that only repeats the chip', () => {
    expect(visibleJobLabelBreaks(one, 'tap').size).toBe(0);
  });

  it('keeps it when the chip names another job or none', () => {
    expect(visibleJobLabelBreaks(one, 'dry')).toBe(one);
    expect(visibleJobLabelBreaks(one, null)).toBe(one);
    expect(visibleJobLabelBreaks(one, undefined)).toBe(one);
  });

  it('keeps every label once the thread moves between jobs', () => {
    const two = new Map([['m1', job('tap')], ['m3', job('dry')]]);
    expect(visibleJobLabelBreaks(two, 'tap')).toBe(two);
  });

  it('keeps a lone "Other messages" label', () => {
    const none = new Map([['m1', { kind: 'none' as const }]]);
    expect(visibleJobLabelBreaks(none, 'tap')).toBe(none);
  });
});
