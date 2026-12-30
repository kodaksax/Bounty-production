/**
 * The take-down confirmation names the job it removes and the offers it
 * declines, so a poster with several jobs can tell which one goes.
 */
import { describeTakeDown, jobNameForDialog, DIALOG_JOB_NAME_MAX } from '../../../lib/my-jobs/take-down';

const nothingHeld = { refundAmount: 0, destination: null } as const;

describe('describeTakeDown names the job', () => {
  it('puts the title in the question and the body', () => {
    const copy = describeTakeDown({ is_for_honor: false, title: 'Rake leaves' }, nothingHeld, 'not_charged');
    expect(copy.title).toBe('Take down \u201cRake leaves\u201d?');
    expect(copy.body).toBe("\u201cRake leaves\u201d will be removed from Bounty. This can't be undone.");
    expect(copy.confirmLabel).toBe('Yes, take it down');
    expect(copy.cancelLabel).toBe('Keep my job');
  });

  it('says how many offers it declines', () => {
    const one = describeTakeDown({ is_for_honor: false, title: 'Rake leaves' }, nothingHeld, 'not_charged', 1);
    expect(one.body).toContain('The 1 offer on it will be declined.');
    const three = describeTakeDown({ is_for_honor: false, title: 'Rake leaves' }, nothingHeld, 'not_charged', 3);
    expect(three.body).toContain('The 3 offers on it will be declined.');
    const none = describeTakeDown({ is_for_honor: false, title: 'Rake leaves' }, nothingHeld, 'not_charged', 0);
    expect(none.body).not.toContain('offer');
  });

  it('names the job when money is held too', () => {
    const copy = describeTakeDown(
      { is_for_honor: false, title: 'Rake leaves' },
      { refundAmount: 20, destination: 'wallet' } as never,
      'unknown'
    );
    expect(copy.title).toBe('Take down \u201cRake leaves\u201d?');
    expect(copy.body).toContain('\u201cRake leaves\u201d will be removed');
  });

  it('falls back to the old wording without a title', () => {
    const copy = describeTakeDown({ is_for_honor: false, title: '  ' }, nothingHeld, 'not_charged', 2);
    expect(copy.title).toBe('Take this job down?');
    expect(copy.body).toBe("It will be removed, along with any offers. This can't be undone.");
  });
});

describe('jobNameForDialog', () => {
  it('quotes a short title as is, with spaces tidied', () => {
    expect(jobNameForDialog('  Clear   the garage ')).toBe('\u201cClear the garage\u201d');
  });

  it('cuts a long title with an ellipsis', () => {
    const long = 'Upholster ten dining room seat covers with a wood frame and new foam';
    const name = jobNameForDialog(long)!;
    expect(name.endsWith('\u2026\u201d')).toBe(true);
    expect(name.length).toBeLessThanOrEqual(DIALOG_JOB_NAME_MAX + 2);
  });

  it('is null with no title', () => {
    expect(jobNameForDialog(null)).toBeNull();
    expect(jobNameForDialog('')).toBeNull();
  });
});
