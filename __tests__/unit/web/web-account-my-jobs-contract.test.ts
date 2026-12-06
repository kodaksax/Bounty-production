/**
 * GET /my-jobs and the thread strip in supabase/functions/web-account/index.ts
 * (Deno; no handler harness here), pinned at the source. Review findings on
 * #1027 (2026-12-04):
 * - a failed read must fail the request, not show the wrong state;
 * - one capped message window across every thread let a busy thread hide a
 *   quiet one;
 * - history windows before ranking could drop work the viewer is doing;
 * - submissions on jobs the viewer only applied to were read for every hunter;
 * - a Stripe chargeback blocked release but the pinned card still offered it.
 */
import * as fs from 'fs';
import * as path from 'path';

const SRC = fs.readFileSync(path.resolve(__dirname, '../../../supabase/functions/web-account/index.ts'), 'utf8');
const myJobs = SRC.slice(SRC.indexOf("subPath === '/my-jobs'"), SRC.indexOf("subPath === '/bounty'"));

describe('web-account GET /my-jobs', () => {
  it('checks every second-stage read and throws on an error', () => {
    expect(myJobs).toContain('for (const r of [pending, postedSubs, workSubs, disputes, cancels, myParts] as any[]) {');
    expect(myJobs).toContain('if (r?.error) throw r.error');
    expect(myJobs).toContain('if (convErr) throw convErr');
    expect(myJobs).toContain('if (otherErr) throw otherErr');
  });

  it('reads last message and unread per conversation as the viewer, not from one shared window', () => {
    expect(myJobs).toContain("asUser.rpc('get_conversation_summaries')");
    expect(myJobs).not.toContain('.limit(1000)');
  });

  it('uses the app windows and reads accepted work on its own', () => {
    expect(myJobs).toContain(".eq('status', 'accepted')");
    const postsQuery = myJobs.slice(myJobs.indexOf("admin.from('bounties').select('*')"), myJobs.indexOf("admin.from('bounty_requests')"));
    expect(postsQuery).toContain('.limit(200)');
    expect(myJobs.match(/\.limit\(200\)/g)?.length).toBeGreaterThanOrEqual(3);
  });

  it("reads only the viewer's own submissions on jobs they work on or applied to", () => {
    const workSubs = myJobs.slice(myJobs.indexOf('workBountyIds.length'), myJobs.indexOf('ACTIVE_DISPUTE_STATUSES'));
    expect(workSubs).toContain(".eq('hunter_id', userId)");
  });

  it('passes public names to the app rules', () => {
    expect(myJobs).toContain('publicNames,');
  });
});

describe('web-account thread strip and pinned card', () => {
  it('treats a Stripe chargeback as an active dispute for the shared thread rules', () => {
    expect(SRC).toContain("status: state.dispute.status === 'stripe_dispute' ? 'under_review' : state.dispute.status");
  });

  it('says "held" only from the payout stage the server read', () => {
    expect(SRC.match(/moneyHeld: moneyHeldFor\(b, state\.payoutStage\)/g)?.length).toBe(3);
  });
});
