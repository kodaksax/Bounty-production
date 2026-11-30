/**
 * Whole-Job Test rerun (2026-11-29): a helper with an offer waiting saw
 * "You're all caught up" and "We'll tell you as soon as someone chooses you",
 * while the job page said "We'll tell you either way".
 */
import { describeNothingNeedsYou } from '../../../lib/my-jobs/nothing-needs-you';
import { offerToldEitherWay } from '../../../lib/utils/hunter-stage-copy';
import { FOCUS_POLICY } from '../../../lib/constants/focus-policy';

describe('describeNothingNeedsYou', () => {
  it('is "all caught up" only when no offer is waiting', () => {
    expect(describeNothingNeedsYou([])).toEqual({
      icon: 'check-circle',
      title: "You're all caught up",
      message: 'Your finished jobs are under Switch.',
    });
  });

  it("with one offer waiting, names the poster and uses the job page's words", () => {
    const copy = describeNothingNeedsYou([{ posterName: 'Lee Wright' }]);
    expect(copy.title).toBe('Your offer is with Lee');
    expect(copy.title).not.toMatch(/caught up/);
    expect(copy.message).toBe(offerToldEitherWay('Lee Wright'));
    expect(copy.message).not.toMatch(/chooses you/);
  });

  it('with several waiting, says how many and keeps the same promise', () => {
    const copy = describeNothingNeedsYou([{ posterName: 'Lee' }, { posterName: null }]);
    expect(copy.title).toBe('Your 2 offers are waiting for an answer');
    expect(copy.message).toBe("We'll tell you either way, as soon as each poster decides.");
  });

  it('never promises "either way" while the not-chosen notice is off', () => {
    const was = FOCUS_POLICY.othersToldOnHire;
    (FOCUS_POLICY as { othersToldOnHire: boolean }).othersToldOnHire = false;
    try {
      expect(describeNothingNeedsYou([{ posterName: 'Lee' }]).message).toBe("We'll tell you as soon as Lee decides.");
      expect(describeNothingNeedsYou([{ posterName: 'Lee' }, { posterName: 'Ana' }]).message).not.toMatch(/either way/);
    } finally {
      (FOCUS_POLICY as { othersToldOnHire: boolean }).othersToldOnHire = was;
    }
  });
});
