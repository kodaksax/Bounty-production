/**
 * What a poster can still change on a job they posted (lib/my-jobs/edit-lock).
 * Open and nobody hired: editable. With offers in, only the title, description
 * and location; the pay and requirements stay as they are. Hired or ended:
 * nothing.
 */
import { Alert } from 'react-native';
import {
  applyOfferLock,
  changesLockedTerms,
  onlyDetails,
  trackJobDetailsEdited,
  trackJobEditBlocked,
} from '../../../lib/my-jobs/edit-lock';
import { analyticsService } from '../../../lib/services/analytics-service';
import { canPosterCancelBounty } from '../../../lib/services/bounty-cancel-refund';

const paid = { id: 'b1', title: 'Haul a trailer', description: 'Old trailer.', amount: 40, is_for_honor: false };

describe('which bounty states can be edited (canPosterCancelBounty) — each state', () => {
  it.each([
    ['open, nobody hired', { status: 'open' }, true],
    ['open, someone hired', { status: 'open', accepted_by: 'h1' }, false],
    ['in progress', { status: 'in_progress', accepted_by: 'h1' }, false],
    ['cancellation requested', { status: 'cancellation_requested', accepted_by: 'h1' }, false],
    ['completed', { status: 'completed', accepted_by: 'h1' }, false],
    ['cancelled', { status: 'cancelled' }, false],
  ])('%s', (_name, bounty, expected) => {
    expect(canPosterCancelBounty(bounty as never)).toBe(expected);
  });
});

describe('changesLockedTerms', () => {
  it('the words of the job are not terms', () => {
    expect(changesLockedTerms(paid, { title: 'New', description: 'Trailer is 12 ft.', location: 'Austin, TX' })).toBe(false);
  });

  it('re-sending the same amount and honor flag is not a change', () => {
    expect(changesLockedTerms(paid, { amount: 40, is_for_honor: false })).toBe(false);
    expect(changesLockedTerms({ amount: 0, is_for_honor: true }, { amount: 0, is_for_honor: true })).toBe(false);
  });

  it('a new amount, honor flag, category or requirements is a change', () => {
    expect(changesLockedTerms(paid, { amount: 60 })).toBe(true);
    expect(changesLockedTerms(paid, { amount: 0, is_for_honor: true })).toBe(true);
    expect(changesLockedTerms(paid, { category: 'moving' } as never)).toBe(true);
    expect(changesLockedTerms(paid, { requirements_payload: null } as never)).toBe(true);
  });
});

it('onlyDetails keeps the title, description and location and drops the rest', () => {
  expect(
    onlyDetails({ title: 'T', description: 'D', location: 'L', amount: 99, is_for_honor: true, category: 'x' } as never)
  ).toEqual({ title: 'T', description: 'D', location: 'L' });
});

describe('applyOfferLock', () => {
  let alert: jest.SpyInstance;
  let track: jest.SpyInstance;
  beforeEach(() => {
    alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    track = jest.spyOn(analyticsService, 'trackEvent').mockResolvedValue(undefined);
  });
  afterEach(() => {
    alert.mockRestore();
    track.mockRestore();
  });

  const edit = { title: 'T', description: 'D', location: undefined, amount: 40, is_for_honor: false };

  it('no offers: the whole edit is saved', () => {
    expect(applyOfferLock(paid, { ...edit, amount: 60 }, false, 'job_screen')).toEqual({ ...edit, amount: 60 });
  });

  it('offers in, words only: only the details are saved', () => {
    expect(applyOfferLock(paid, edit, true, 'job_screen')).toEqual({ title: 'T', description: 'D', location: undefined });
    expect(alert).not.toHaveBeenCalled();
  });

  it('offers in, pay changed: nothing is saved and the poster is told what can still change', () => {
    expect(applyOfferLock(paid, { ...edit, amount: 60 }, true, 'my_jobs')).toBeNull();
    expect(alert.mock.calls[0][1]).toContain('You can still change the title, description, and location.');
    expect(track).toHaveBeenCalledWith('bounty_edit_blocked', expect.objectContaining({ reason: 'offer_arrived_mid_edit' }));
  });
});

describe('analytics', () => {
  let track: jest.SpyInstance;
  beforeEach(() => {
    track = jest.spyOn(analyticsService, 'trackEvent').mockResolvedValue(undefined);
  });
  afterEach(() => track.mockRestore());

  it('a saved edit sends field names only, never their text', () => {
    trackJobDetailsEdited(paid, { title: paid.title, description: 'Trailer is 12 ft.', location: undefined }, 'job_screen', true);
    expect(track).toHaveBeenCalledWith('bounty_details_edited', {
      bounty_id: 'b1',
      role: 'poster',
      surface: 'job_screen',
      terms_locked: true,
      fields_changed: ['description'],
    });
    expect(JSON.stringify(track.mock.calls[0])).not.toContain('12 ft');
  });

  it('a blocked edit sends the reason', () => {
    trackJobEditBlocked('b1', 'my_jobs', 'hired');
    expect(track).toHaveBeenCalledWith('bounty_edit_blocked', { bounty_id: 'b1', role: 'poster', surface: 'my_jobs', reason: 'hired' });
  });
});
