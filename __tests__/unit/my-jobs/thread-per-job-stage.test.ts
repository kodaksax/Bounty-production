/**
 * Thread per job (Whole-Job Test 2026-11-24, Ray: two jobs from one poster).
 * In My Jobs, a message about job B must not make job A "working", on either
 * side; liveJobCountWith counts the jobs the two have going from both sides.
 */
import { buildMyJobs, liveJobCountWith } from '../../../lib/my-jobs/build-my-jobs';
import type { Conversation } from '../../../lib/types';
import { bounty, makeInput, ME, request } from './fixtures';

const LEE = 'lee';
const HIRED_AT = '2026-11-20T10:00:00Z';
const NOW = new Date('2026-11-20T14:00:00Z');
const AN_HOUR_AGO = '2026-11-20T13:00:00Z';

const thread = (id: string, bountyId: string | null, over: Partial<Conversation> = {}): Conversation =>
  ({
    id,
    isGroup: false,
    name: 'Lee',
    participantIds: [ME, LEE],
    ...(bountyId ? { bountyId } : {}),
    myLastMessageAt: null,
    otherLastMessageAt: null,
    ...over,
  }) as Conversation;

function helperCards(conversations: Conversation[]) {
  const tap = bounty({ id: 'tap', title: 'Fix a dripping kitchen tap', status: 'in_progress', accepted_by: ME, poster_id: LEE, username: 'Lee' } as any);
  const dry = bounty({ id: 'dry', title: 'Pick up my dry cleaning', status: 'in_progress', accepted_by: ME, poster_id: LEE, username: 'Lee' } as any);
  const input = makeInput({
    hunterRequests: [
      request({ bounty: tap, status: 'accepted', accepted_at: HIRED_AT } as any),
      request({ bounty: dry, status: 'accepted', accepted_at: HIRED_AT } as any),
    ],
    conversations,
    now: NOW,
  });
  return { input, cards: new Map(buildMyJobs(input).jobs.map((j) => [j.bountyId, j])) };
}

describe('helper side (Ray, two jobs from Lee)', () => {
  it('his message in the dry-cleaning thread does not make the tap job "working"', () => {
    const { cards } = helperCards([
      thread('t-tap', 'tap'),
      thread('t-dry', 'dry', { myLastMessageAt: AN_HOUR_AGO }),
    ]);
    // The tap job: hired, nothing said about it yet. (Before thread per job
    // it read "You're doing this job" from the dry-cleaning message.)
    expect(cards.get('tap')!.status.text).toBe('Lee chose you for this job');
    expect(cards.get('tap')!.detail).toMatch(/^Message Lee to agree a day and time\./);
    // The dry-cleaning job, where he did write: working.
    expect(cards.get('dry')!.status.text).toBe("You're doing Lee's job");
  });

  it('counts both jobs as live with Lee', () => {
    const { input } = helperCards([]);
    expect(liveJobCountWith(input, LEE)).toBe(2);
    expect(liveJobCountWith(input, 'someone-else')).toBe(0);
    expect(liveJobCountWith(input, null)).toBe(0);
  });
});

describe('liveJobCountWith', () => {
  it('counts jobs the viewer posted and gave to them, not finished ones or other people’s', () => {
    const input = makeInput({
      postedBounties: [
        bounty({ id: 'a', status: 'in_progress', accepted_by: LEE }),
        bounty({ id: 'b', status: 'completed', accepted_by: LEE }),
        bounty({ id: 'c', status: 'in_progress', accepted_by: 'zed' }),
        bounty({ id: 'd', status: 'open' }),
      ],
      now: NOW,
    });
    expect(liveJobCountWith(input, LEE)).toBe(1);
  });
});
