/**
 * Home's "Your jobs" (lib/my-jobs/home-your-jobs.ts): which jobs it lists,
 * in what order, and the two lines a row says, from the real My Jobs builder.
 */
import { buildMyJobs } from '../../../lib/my-jobs/build-my-jobs';
import { HOME_YOUR_JOBS_COPY, homeYourJobs } from '../../../lib/my-jobs/home-your-jobs';
import type { BountyRequestWithDetails } from '../../../lib/services/bounty-request-service';
import type { CompletionSubmission } from '../../../lib/services/completion-service';
import { bounty, conversation, makeInput, ME, NOW, request, submission } from './fixtures';

const HELPER = 'helper-1';
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

function offers(bountyId: string, n: number): BountyRequestWithDetails[] {
  return Array.from({ length: n }, (_, i) =>
    request({ bounty: bounty({ id: bountyId }), hunter_id: `h${i}`, id: `o-${bountyId}-${i}` })
  );
}

function model() {
  const open = bounty({ id: 'open-3', title: 'Remove old furniture from my garage', created_at: daysAgo(3) });
  const review = bounty({ id: 'review', status: 'in_progress', accepted_by: HELPER });
  const working = bounty({ id: 'working', status: 'in_progress', accepted_by: HELPER });
  const doneRecently = bounty({ id: 'done-2d', status: 'completed', accepted_by: HELPER, completed_at: daysAgo(2) } as never);
  const doneLongAgo = bounty({ id: 'done-9d', status: 'completed', accepted_by: HELPER, completed_at: daysAgo(9) } as never);
  const theirs = bounty({ id: 'theirs', status: 'in_progress', accepted_by: ME, poster_id: 'poster-2' });
  const offerOnly = bounty({ id: 'offer-only', poster_id: 'poster-3' });
  const subs = new Map<string, CompletionSubmission>([['review', submission({ bounty_id: 'review', hunter_id: HELPER })]]);
  return buildMyJobs(
    makeInput({
      postedBounties: [doneLongAgo, working, doneRecently, review, open],
      hunterRequests: [
        request({ bounty: theirs, status: 'accepted', accepted_at: daysAgo(1) } as never),
        request({ bounty: offerOnly }),
      ],
      pendingApplicationsByBounty: new Map([['open-3', offers('open-3', 3)]]),
      conversations: [
        conversation({
          id: 'c-working',
          participantIds: [ME, HELPER],
          bountyId: 'working',
          otherLastMessageAt: daysAgo(0.1),
        } as never),
      ],
      getHireTime: () => daysAgo(1),
      getSubmission: (id) => subs.get(id),
    })
  );
}

describe('homeYourJobs', () => {
  it('lists jobs that need you, then jobs waiting on someone else, then jobs finished in the last 7 days', () => {
    const rows = homeYourJobs(model().jobs, NOW);
    expect(rows.map((r) => [r.group, r.job.bountyId])).toEqual([
      // Chosen as the helper, nothing said yet: agreeing a time is their move.
      ['needs_you', 'theirs'],
      ['needs_you', 'review'],
      ['needs_you', 'open-3'],
      ['waiting', 'working'],
      ['finished', 'done-2d'],
    ]);
  });

  it('leaves out jobs finished more than 7 days ago and offers that are not jobs yet', () => {
    const ids = homeYourJobs(model().jobs, NOW).map((r) => r.job.bountyId);
    expect(ids).not.toContain('done-9d');
    expect(ids).not.toContain('offer-only');
  });

  it("prints the job page's step line, and its next step when the move is the viewer's", () => {
    const m = model();
    const rows = homeYourJobs(m.jobs, NOW);
    const byId = new Map(rows.map((r) => [r.job.bountyId, r]));
    for (const row of rows) expect(row.stepLine).toBe(row.job.stageLine);

    expect(byId.get('open-3')!.stepLine).toMatch(/^Step 2 of 5 · /);
    expect(byId.get('open-3')!.nextLine).toBe(HOME_YOUR_JOBS_COPY.next('See each person'));
    expect(byId.get('review')!.nextLine).toBe(HOME_YOUR_JOBS_COPY.next('Review the completed work'));
    // Not the viewer's move: what's happening, never "Next: …".
    expect(byId.get('working')!.nextLine).not.toMatch(/^Next:/);
    expect(byId.get('working')!.nextLine).toBe(byId.get('working')!.job.status.text);
  });

  it('a new message names who wrote, not the stage\'s step', () => {
    const working = bounty({ id: 'w', status: 'in_progress', accepted_by: HELPER });
    const m = buildMyJobs(
      makeInput({
        postedBounties: [working],
        conversations: [
          conversation({ id: 'c', name: 'Ana', participantIds: [ME, HELPER], bountyId: 'w', unread: 2, otherLastMessageAt: daysAgo(0.1) } as never),
        ],
        getHireTime: () => daysAgo(1),
      })
    );
    const [row] = homeYourJobs(m.jobs, NOW);
    expect(row.group).toBe('needs_you');
    expect(row.nextLine).toBe('Ana sent you a message');
  });

  it('lists nothing for someone with no jobs', () => {
    expect(homeYourJobs(buildMyJobs(makeInput()).jobs, NOW)).toEqual([]);
  });
});
