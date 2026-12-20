/**
 * Audit 2026-12-12 (A-03, B-02): the two prompts sent after a finished job.
 * "Rate now" must open the job it is about, and "Post another bounty" must
 * open the composer, not the retired combined postings screen.
 */
import { MOMENT_REGISTRY } from '../../../../lib/moments/registry';
import { momentRoute } from '../../../../lib/moments/route';

const def = (type: string) => {
  const found = MOMENT_REGISTRY.find(d => d.type === type);
  if (!found) throw new Error(`no moment ${type}`);
  return found;
};

describe('completion moments route somewhere useful', () => {
  it('rate_completed_bounty opens the helper payout screen of that bounty', () => {
    const rate = def('rate_completed_bounty');
    expect(rate.routeFor?.({ bountyId: 'abc' })).toBe('/in-progress/abc/hunter/payout');
  });

  it('rate_completed_bounty falls back to its static route without a bounty id', () => {
    const rate = def('rate_completed_bounty');
    expect(rate.routeFor?.({})).toBeNull();
    expect(rate.routeFor?.(undefined)).toBeNull();
    expect(rate.routeFor?.({ bountyId: 42 })).toBeNull();
  });

  it('bounty_completed_followup opens the composer', () => {
    expect(def('bounty_completed_followup').action).toEqual({ type: 'composer', entryPoint: 'moment_post_again' });
  });

  it('post_first_bounty opens the composer, whatever the flag says', () => {
    expect(def('post_first_bounty').action).toEqual({ type: 'composer', entryPoint: 'moment_post_first_bounty' });
  });

  it('no moment points at the retired postings screen', () => {
    for (const moment of MOMENT_REGISTRY) {
      expect([moment.type, JSON.stringify(moment.action)]).toEqual([moment.type, expect.not.stringContaining('postings-screen')]);
    }
  });
});

describe('momentRoute (what MomentsProvider.accept pushes)', () => {
  const rate = def('rate_completed_bounty');
  const action = rate.action as { type: 'navigate'; route: string };

  it('uses the queued bounty when there is one', () => {
    expect(momentRoute(rate, action, { bountyId: 'b-1' })).toBe('/in-progress/b-1/hunter/payout');
  });

  it('falls back to the static route otherwise', () => {
    expect(momentRoute(rate, action, undefined)).toBe('/tabs/bounty-app');
    expect(momentRoute({}, { type: 'navigate', route: '/profile/edit' }, { bountyId: 'x' })).toBe('/profile/edit');
  });
});
