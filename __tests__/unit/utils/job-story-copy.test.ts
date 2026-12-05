import { JARGON } from '../../helpers/jargon';
import { JOB_STORY_KINDS, type JobStoryRow } from '../../../lib/services/job-story-service';
import { STORY_EARLIER, jobStory, storyFromEvents, storyFromTimestamps } from '../../../lib/utils/job-story-copy';

// A Wednesday; formatJobDay names days within the week.
const NOW = new Date('2026-11-25T18:00:00');
const MON = '2026-11-23T10:00:00';
const TUE = '2026-11-24T10:00:00';
const WED = '2026-11-25T09:00:00';

function row(kind: JobStoryRow['kind'], at: string, extra: Partial<JobStoryRow> = {}): JobStoryRow {
  return { kind, at: new Date(at).toISOString(), actor: null, amount: null, revision: null, isEstimate: false, ...extra };
}

// The rows get_job_story returned on staging for job 92cb5875 (2026-11-29),
// on a timeline spread over the week so each line gets its own day.
const POSTER_ROWS: JobStoryRow[] = [
  row('posted', MON, { actor: 'you' }),
  row('offer', MON, { actor: null }),
  row('offer', MON, { actor: 'helper' }),
  row('chosen', TUE, { actor: 'you' }),
  row('paid_in', TUE, { actor: 'you', amount: 25 }),
  row('submitted', WED, { actor: 'helper', revision: 0 }),
  row('approved', WED),
  row('paid', WED, { actor: 'helper' }),
];
const HELPER_ROWS: JobStoryRow[] = [
  row('posted', MON, { actor: 'poster' }),
  row('offer', MON, { actor: 'you' }),
  row('chosen', TUE, { actor: 'poster' }),
  row('paid_in', TUE, { actor: 'poster', amount: 25 }),
  row('submitted', WED, { actor: 'you', revision: 0 }),
  row('approved', WED),
  row('paid', WED, { actor: 'you', amount: 23.75 }),
];

describe('storyFromEvents — poster', () => {
  it('tells the whole job in order, offers grouped, the hire and money in one line', () => {
    expect(storyFromEvents({ side: 'poster', rows: POSTER_ROWS, otherName: 'Sam Reyes', now: NOW })).toEqual([
      { when: 'Monday', what: 'You posted the job' },
      { when: 'Monday', what: '2 people made offers' },
      { when: 'Yesterday', what: 'You chose Sam and paid $25 into Bounty' },
      { when: 'Today', what: 'Sam sent the finished work' },
      { when: 'Today', what: 'You approved the work' },
      { when: 'Today', what: 'Bounty released the money to Sam' },
    ]);
  });

  it('names only the chosen helper for a single offer; anyone else is "Someone"', () => {
    const lines = storyFromEvents({
      side: 'poster',
      rows: [row('offer', MON, { actor: 'helper' }), row('offer', TUE, { actor: null })],
      otherName: 'Sam',
      now: NOW,
    });
    expect(lines.map((l) => l.what)).toEqual(['Sam made an offer', 'Someone made an offer']);
  });

  it('the send-back loop, round by round', () => {
    const lines = storyFromEvents({
      side: 'poster',
      rows: [
        row('submitted', MON, { actor: 'helper', revision: 0 }),
        row('sent_back', MON, { revision: 0 }),
        row('submitted', TUE, { actor: 'helper', revision: 1 }),
      ],
      otherName: 'Sam',
      now: NOW,
    });
    expect(lines.map((l) => l.what)).toEqual(['Sam sent the finished work', 'You asked Sam for a change', 'Sam sent the work again']);
  });

  it('keeps the chosen and paid lines apart when they fall on different days', () => {
    const lines = storyFromEvents({
      side: 'poster',
      rows: [row('chosen', MON, { actor: 'you' }), row('paid_in', TUE, { actor: 'you', amount: 40 })],
      otherName: 'Sam',
      now: NOW,
    });
    expect(lines.map((l) => l.what)).toEqual(['You chose Sam', 'You paid $40 into Bounty']);
  });

  it('a day the server only estimated says "Earlier", never a guessed day', () => {
    const lines = storyFromEvents({ side: 'poster', rows: [row('approved', MON, { isEstimate: true })], otherName: 'Sam', now: NOW });
    expect(lines).toEqual([{ when: STORY_EARLIER, what: 'You approved the work' }]);
  });

  it('puts the first message where it falls in time', () => {
    const lines = storyFromEvents({
      side: 'poster',
      rows: [row('posted', MON, { actor: 'you' }), row('chosen', MON, { actor: 'you' }), row('submitted', WED, { actor: 'helper', revision: 0 })],
      otherName: 'Sam',
      firstTalk: { at: new Date(TUE).toISOString(), mine: false },
      now: NOW,
    });
    expect(lines.map((l) => l.what)).toEqual(['You posted the job', 'You chose Sam', 'Sam messaged you', 'Sam sent the finished work']);
  });

  it('keeps the server order: "paid" after "approved" even when the ledger timed it a second earlier', () => {
    const lines = storyFromEvents({
      side: 'poster',
      rows: [row('approved', '2026-11-25T09:10:39'), row('paid', '2026-11-25T09:10:38', { actor: 'helper' })],
      otherName: 'Sam',
      firstTalk: null,
      now: NOW,
    });
    expect(lines.map((l) => l.what)).toEqual(['You approved the work', 'Bounty released the money to Sam']);
  });

  it('without a name, "your helper"', () => {
    const lines = storyFromEvents({ side: 'poster', rows: [row('chosen', MON, { actor: 'you' }), row('submitted', TUE, { revision: 0 })], otherName: null, now: NOW });
    expect(lines.map((l) => l.what)).toEqual(['You chose your helper', 'Your helper sent the finished work']);
  });
});

describe('storyFromEvents — helper', () => {
  it('tells the job from their side, with the pay the server recorded', () => {
    expect(storyFromEvents({ side: 'helper', rows: HELPER_ROWS, otherName: 'Lee Park', now: NOW })).toEqual([
      { when: 'Monday', what: 'Lee posted the job' },
      { when: 'Monday', what: 'You made an offer' },
      { when: 'Yesterday', what: 'Lee chose you and paid $25 into Bounty' },
      { when: 'Today', what: 'You sent the finished work' },
      { when: 'Today', what: 'Lee approved the work' },
      { when: 'Today', what: 'Bounty released $23.75 to you' },
    ]);
  });

  it('no amount from the server, no amount in words', () => {
    const lines = storyFromEvents({ side: 'helper', rows: [row('paid', WED, { actor: 'you' })], otherName: 'Lee', now: NOW });
    expect(lines.map((l) => l.what)).toEqual(['Bounty released your pay']);
  });

  it('a problem the poster reported, and a cancel by the poster', () => {
    const lines = storyFromEvents({
      side: 'helper',
      rows: [row('reported', MON, { actor: 'poster' }), row('cancelled', TUE, { actor: 'poster' }), row('refunded', TUE)],
      otherName: 'Lee',
      now: NOW,
    });
    expect(lines.map((l) => l.what)).toEqual(['Lee reported a problem', 'Lee cancelled the job', 'Bounty returned the money to Lee']);
  });

  it('without a name, "the poster"', () => {
    const lines = storyFromEvents({ side: 'helper', rows: [row('card_held', MON, { amount: 40 }), row('sent_back', TUE)], otherName: '  ', now: NOW });
    expect(lines.map((l) => l.what)).toEqual(["The poster's $40 is held by Bounty", 'The poster asked for a change']);
  });
});

describe('plain words on every kind, both sides', () => {
  const actors: JobStoryRow['actor'][] = ['you', 'poster', 'helper', null];
  for (const side of ['poster', 'helper'] as const) {
    it(`${side}: no jargon, and no bare "bounty"`, () => {
      const rows = JOB_STORY_KINDS.flatMap((kind) =>
        actors.flatMap((actor) => [row(kind, MON, { actor, amount: 12.5, revision: 0 }), row(kind, TUE, { actor, revision: 2 })])
      );
      const lines = [
        ...storyFromEvents({ side, rows, otherName: 'Sam', now: NOW }),
        ...storyFromEvents({ side, rows, otherName: null, now: NOW }),
        ...storyFromTimestamps({ side, postedAt: MON, hiredAt: TUE, otherName: 'Sam', paidOnHire: 25, firstTalk: { at: WED, mine: true }, now: NOW }),
      ];
      expect(lines.length).toBeGreaterThan(20);
      for (const l of lines) {
        expect(l.what).not.toMatch(JARGON);
        expect(l.what.trim()).toBe(l.what);
        expect(l.when).toBeTruthy();
      }
    });
  }
});

describe('jobStory — which source', () => {
  const fallback = { postedAt: MON, hiredAt: TUE, paidOnHire: 25 };

  it('uses the server rows when the read succeeded', () => {
    const lines = jobStory({ status: 'ready', side: 'poster', rows: POSTER_ROWS, otherName: 'Sam', fallback, now: NOW });
    expect(lines.map((l) => l.what)).toContain('Sam sent the finished work');
  });

  it('falls back to the job timestamps only when the read failed', () => {
    expect(jobStory({ status: 'failed', side: 'poster', rows: [], otherName: 'Sam', fallback, now: NOW })).toEqual([
      { when: 'Monday', what: 'You posted the job' },
      { when: 'Yesterday', what: 'You chose Sam and paid $25 into Bounty' },
    ]);
    expect(jobStory({ status: 'failed', side: 'helper', rows: [], otherName: 'Lee', fallback: { postedAt: MON, hiredAt: TUE }, now: NOW })).toEqual([
      { when: 'Monday', what: 'Lee posted the job' },
      { when: 'Yesterday', what: 'Lee chose you' },
    ]);
  });

  it('shows nothing while loading, never the fallback first', () => {
    expect(jobStory({ status: 'loading', side: 'poster', rows: [], otherName: 'Sam', fallback, now: NOW })).toEqual([]);
    expect(jobStory({ status: 'idle', side: 'poster', rows: [], otherName: 'Sam', fallback, now: NOW })).toEqual([]);
  });

  it('a successful empty read is an empty story, not the fallback', () => {
    expect(jobStory({ status: 'ready', side: 'poster', rows: [], otherName: 'Sam', fallback, now: NOW })).toEqual([]);
  });
});
