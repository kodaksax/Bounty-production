/**
 * What a shared job link shows to someone who isn't signed in (#1165), and
 * that a deleted or taken-down job shows nothing.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { isSharedBountyVisible, loadSharedBounty, sharedBountyPreview } from '../../supabase/functions/_shared/shared-bounty';

const JOB = { id: 'b1', title: ' Move a couch ', amount: '40.00', is_for_honor: false, category: 'moving', location: 'Austin, TX', status: 'open' };

function admin(bounty: unknown, moderation: unknown = null, moderationError: unknown = null) {
  const from = jest.fn((table: string) => ({
    select: () => ({
      eq: () => ({
        maybeSingle: async () =>
          table === 'bounties' ? { data: bounty, error: null } : { data: moderation, error: moderationError },
      }),
    }),
  }));
  return { from };
}

describe('what a share link may show', () => {
  it('an ordinary job, open or finished', () => {
    expect(isSharedBountyVisible({ status: 'open' }, null)).toBe(true);
    expect(isSharedBountyVisible({ status: 'completed' }, 'clear')).toBe(true);
  });

  it('not one its poster deleted, nor one moderation hides in the app', () => {
    expect(isSharedBountyVisible(null, null)).toBe(false);
    expect(isSharedBountyVisible({ status: 'deleted' }, null)).toBe(false);
    for (const state of ['flagged', 'under_review', 'hidden', 'removed']) expect(isSharedBountyVisible({ status: 'open' }, state)).toBe(false);
  });

  it('hides the same states the app does', () => {
    const migrations = join(__dirname, '../../supabase/migrations');
    const { readdirSync } = jest.requireActual('fs') as typeof import('fs');
    const latest = readdirSync(migrations)
      .sort()
      .map((f) => readFileSync(join(migrations, f), 'utf8'))
      .filter((sql) => /FUNCTION\s+public\.fn_bounty_moderation_visible/i.test(sql))
      .pop()!;
    const states = /NOT IN \(([^)]*)\)/.exec(latest.slice(latest.search(/FUNCTION\s+public\.fn_bounty_moderation_visible/i)))![1];
    for (const state of states.match(/'([a-z_]+)'/g)!.map((s) => s.replace(/'/g, ''))) {
      expect(isSharedBountyVisible({ status: 'open' }, state)).toBe(false);
    }
  });

  it('loads a job, and treats a failed moderation check as hidden', async () => {
    expect(await loadSharedBounty(admin(JOB), 'b1', 'id, title')).toBe(JOB);
    expect(await loadSharedBounty(admin(JOB, { state: 'removed' }), 'b1', 'id, title')).toBeNull();
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await loadSharedBounty(admin(JOB, null, { code: '42P01' }), 'b1', 'id, title')).toBeNull();
    error.mockRestore();
  });

  it('the preview is the share page’s facts and nothing more', () => {
    expect(sharedBountyPreview({ ...JOB, description: 'secret', username: 'sam', poster_id: 'p1', latitude: 1 })).toEqual({
      id: 'b1', title: 'Move a couch', amount: 40, is_for_honor: false, category: 'moving', location: 'Austin, TX', open: true,
    });
    expect(sharedBountyPreview({ id: 'b2', title: '', amount: null, status: 'completed' })).toMatchObject({ title: 'A job on Bounty', amount: 0, open: false });
  });
});

describe('both share functions go through it', () => {
  const read = (p: string) => readFileSync(join(__dirname, '../../supabase/functions', p), 'utf8').replace(/\r\n/g, '\n');
  it.each(['share-bounty/index.ts', 'share-og-image/index.ts'])('%s', (file) => {
    const src = read(file);
    expect(src).toContain('await loadSharedBounty<any>(');
    expect(src).not.toMatch(/from\('bounties'\)\s*\.select\([^)]*title/);
  });

  it('takes down a page published while the job was still up', () => {
    const src = read('share-bounty/index.ts');
    const gone = src.slice(src.indexOf('if (!bounty) {'), src.indexOf('const rewardLine'));
    expect(gone).toContain('await removeSharePage(supabaseAdmin, `bounty/${id}.html`)');
  });

  it('answers with data before counting a page view', () => {
    const src = read('share-bounty/index.ts');
    expect(src.indexOf("get('format') === 'json'")).toBeLessThan(src.indexOf("eventType: 'page_view'"));
  });
});
