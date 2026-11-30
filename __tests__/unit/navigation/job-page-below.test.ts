/**
 * Whole-Job Test rerun (2026-11-29): "Job ›" in a job's chat stacked a second
 * job page. It now pops back to the one below when it is the same job.
 */
import { jobPagePopCount } from '../../../lib/navigation/job-page-below';

const tabs = { name: 'tabs' };
const posterJob = (id: string) => ({ name: 'postings/[bountyId]', params: { bountyId: id } });
const helperJob = (id: string) => ({ name: 'in-progress/[bountyId]/hunter', params: { bountyId: id, screen: 'work-in-progress' } });

describe('jobPagePopCount', () => {
  it('pops one to the poster job page the chat was opened from', () => {
    expect(jobPagePopCount({ index: 2, routes: [tabs, posterJob('tap'), tabs] }, { role: 'poster', bountyId: 'tap' })).toBe(1);
  });

  it('pops past anything stacked between (nearest job page wins)', () => {
    const state = { index: 3, routes: [tabs, posterJob('tap'), { name: 'wallet/connect/embedded-onboarding' }, tabs] };
    expect(jobPagePopCount(state, { role: 'poster', bountyId: 'tap' })).toBe(2);
  });

  it("finds the helper's job page by its own route", () => {
    expect(jobPagePopCount({ index: 2, routes: [tabs, helperJob('tap'), tabs] }, { role: 'hunter', bountyId: 'tap' })).toBe(1);
    expect(jobPagePopCount({ index: 2, routes: [tabs, helperJob('tap'), tabs] }, { role: 'poster', bountyId: 'tap' })).toBeNull();
  });

  it('never pops to a different job (push instead)', () => {
    expect(jobPagePopCount({ index: 2, routes: [tabs, posterJob('other'), tabs] }, { role: 'poster', bountyId: 'tap' })).toBeNull();
    // The nearest job page decides: an older copy of this job further down is not reached past another job.
    expect(
      jobPagePopCount({ index: 4, routes: [tabs, posterJob('tap'), tabs, posterJob('other'), tabs] }, { role: 'poster', bountyId: 'tap' })
    ).toBeNull();
  });

  it('reads the job id from the nested screen params when the layout route lacks it', () => {
    const nested = { name: 'postings/[bountyId]', params: { screen: 'index', params: { bountyId: 'tap' } } };
    expect(jobPagePopCount({ index: 2, routes: [tabs, nested, tabs] }, { role: 'poster', bountyId: 'tap' })).toBe(1);
    expect(jobPagePopCount({ index: 2, routes: [tabs, nested, tabs] }, { role: 'poster', bountyId: 'other' })).toBeNull();
  });

  it('pushes when there is no job page below, or no state', () => {
    expect(jobPagePopCount({ index: 0, routes: [tabs] }, { role: 'poster', bountyId: 'tap' })).toBeNull();
    expect(jobPagePopCount(undefined, { role: 'poster', bountyId: 'tap' })).toBeNull();
  });
});
