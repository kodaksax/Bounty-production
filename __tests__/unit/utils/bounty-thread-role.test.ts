/**
 * Whole-Job Test rerun (2026-11-29): /tabs/bounty-thread/<id> without ?role
 * opened the helper's side for everyone. The role now comes from the job.
 */
import { inferThreadRole, parseThreadRole } from '../../../lib/utils/bounty-thread-role';

describe('parseThreadRole', () => {
  it('accepts only the two roles', () => {
    expect(parseThreadRole('poster')).toBe('poster');
    expect(parseThreadRole('hunter')).toBe('hunter');
    expect(parseThreadRole(['poster'])).toBe('poster');
    for (const raw of [undefined, null, '', 'helper', 'POSTER']) expect(parseThreadRole(raw)).toBeNull();
  });
});

describe('inferThreadRole', () => {
  const job = { posterId: 'p1', userId: 'p1', acceptedBy: 'h1', hasApplication: false };
  it('gives the poster the poster side, never the helper side', () => {
    expect(inferThreadRole({ ...job, viewerId: 'p1' })).toBe('poster');
    expect(inferThreadRole({ ...job, posterId: null, viewerId: 'p1' })).toBe('poster');
  });
  it('gives the hired helper and an applicant the helper side', () => {
    expect(inferThreadRole({ ...job, viewerId: 'h1' })).toBe('hunter');
    expect(inferThreadRole({ ...job, viewerId: 'a1', hasApplication: true })).toBe('hunter');
  });
  it('says "none" for anyone else, and for a signed-out viewer', () => {
    expect(inferThreadRole({ ...job, viewerId: 'x1' })).toBe('none');
    expect(inferThreadRole({ ...job, viewerId: null })).toBe('none');
  });
});
