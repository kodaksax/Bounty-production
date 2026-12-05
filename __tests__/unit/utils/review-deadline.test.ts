/**
 * The 72-hour review window both sides see (trust-spine audit T6).
 * Dates are built in device-local time so the assertions hold in any TZ.
 *
 * These describe the window as it reads once it is live, so the flag is on
 * here. Its default-off state is covered in review-window-flag.test.ts.
 */
jest.mock('../../../lib/feature-flags', () => ({
  ...jest.requireActual('../../../lib/feature-flags'),
  REVIEW_WINDOW_ENABLED: true,
}));

import {
  REVIEW_WINDOW_HOURS,
  formatReviewDeadline,
  getReviewDeadline,
  getReviewDeadlineStatus,
} from '../../../lib/utils/review-deadline';
import {
  resolveBountyLifecycle,
} from '../../../lib/utils/bounty-lifecycle';
import { reviewDeadlineLine } from '../../../lib/utils/hunter-stage-copy';
import { posterReviewDeadlineLine } from '../../../lib/utils/poster-stage-copy';

// Tuesday 2026-10-06 15:00 local.
const SUBMITTED = new Date(2026, 9, 6, 15, 0);
const HOUR = 3600 * 1000;

describe('getReviewDeadline', () => {
  it('is submitted_at + 72h, matching completion_review_policy.window_hours', () => {
    expect(REVIEW_WINDOW_HOURS).toBe(72);
    expect(getReviewDeadline(SUBMITTED)!.getTime()).toBe(SUBMITTED.getTime() + 72 * HOUR);
    expect(getReviewDeadline(SUBMITTED.toISOString())!.getTime()).toBe(SUBMITTED.getTime() + 72 * HOUR);
  });

  it('returns null without a usable timestamp', () => {
    expect(getReviewDeadline(null)).toBeNull();
    expect(getReviewDeadline(undefined)).toBeNull();
    expect(getReviewDeadline('not a date')).toBeNull();
  });
});

describe('formatReviewDeadline', () => {
  const deadline = new Date(2026, 9, 9, 15, 0); // Friday 3:00 pm

  it('names the weekday within the week', () => {
    expect(formatReviewDeadline(deadline, new Date(2026, 9, 6, 16, 0))).toBe('Friday at 3:00 pm');
  });

  it('says tomorrow / today / yesterday when close', () => {
    expect(formatReviewDeadline(deadline, new Date(2026, 9, 8, 9, 0))).toBe('tomorrow at 3:00 pm');
    expect(formatReviewDeadline(deadline, new Date(2026, 9, 9, 8, 0))).toBe('today at 3:00 pm');
    expect(formatReviewDeadline(deadline, new Date(2026, 9, 10, 8, 0))).toBe('yesterday at 3:00 pm');
  });

  it('formats midnight, noon and minutes, in the job pages\' lowercase clock', () => {
    const now = new Date(2026, 9, 9, 0, 0);
    expect(formatReviewDeadline(new Date(2026, 9, 9, 0, 5), now)).toBe('today at 12:05 am');
    expect(formatReviewDeadline(new Date(2026, 9, 9, 12, 30), now)).toBe('today at 12:30 pm');
  });

  it('falls back to a date beyond a week', () => {
    expect(formatReviewDeadline(deadline, new Date(2026, 8, 20, 9, 0))).toBe('Oct 9 at 3:00 pm');
  });
});

describe('getReviewDeadlineStatus', () => {
  const during = new Date(SUBMITTED.getTime() + 30 * HOUR); // Wednesday 9 PM
  const after = new Date(SUBMITTED.getTime() + 73 * HOUR);

  it('tells the hunter when the poster must act, and that a person at Bounty looks otherwise', () => {
    const s = getReviewDeadlineStatus(SUBMITTED, 'hunter', during, { otherName: 'Lee Wright' })!;
    expect(s.overdue).toBe(false);
    expect(s.message).toBe(
      "Lee has until Friday at 3:00 pm to check your work. If Lee doesn't answer by then, a person at Bounty will look at it."
    );
  });

  it('tells the poster the same deadline from their side', () => {
    const s = getReviewDeadlineStatus(SUBMITTED, 'poster', during, { otherName: 'Ray' })!;
    expect(s.message).toBe(
      "You have until Friday at 3:00 pm to check Ray's work. If you don't answer by then, a person at Bounty will look at it."
    );
  });

  it('without a name: "the poster" / "your helper"', () => {
    expect(getReviewDeadlineStatus(SUBMITTED, 'hunter', during)!.message).toMatch(/^The poster has until .* If the poster doesn't answer/);
    expect(getReviewDeadlineStatus(SUBMITTED, 'poster', during)!.message).toMatch(/to check your helper's work\./);
  });

  it('after the window, before the server escalates: a person "will look at it soon"', () => {
    const h = getReviewDeadlineStatus(SUBMITTED, 'hunter', after, { otherName: 'Lee' })!;
    const p = getReviewDeadlineStatus(SUBMITTED, 'poster', after, { otherName: 'Ray' })!;
    expect(h.overdue).toBe(true);
    expect(h.message).toBe(
      "Lee didn't answer by today at 3:00 pm, so a person at Bounty will look at your work soon. Lee can still approve it."
    );
    expect(p.message).toBe(
      "You didn't answer by today at 3:00 pm, so a person at Bounty will look at it soon. You can still approve the work or ask for a change."
    );
  });

  it('after the server escalates (review_escalated_at): a person "is looking"', () => {
    const escalatedAt = new Date(SUBMITTED.getTime() + 72.1 * HOUR).toISOString();
    const h = getReviewDeadlineStatus(SUBMITTED, 'hunter', after, { otherName: 'Lee', escalatedAt })!;
    const p = getReviewDeadlineStatus(SUBMITTED, 'poster', after, { otherName: 'Ray', escalatedAt })!;
    expect(h.message).toMatch(/so a person at Bounty is looking at your work\. Lee can still approve it\.$/);
    expect(p.message).toMatch(/so a person at Bounty is looking at it\. You can still approve the work or ask for a change\.$/);
  });

  it('is the same sentence the job pages show (one owner: reviewDeadlineSentence)', () => {
    const deadline = getReviewDeadline(SUBMITTED)!;
    for (const now of [during, after]) {
      for (const escalated of [false, true]) {
        const escalatedAt = escalated ? after.toISOString() : null;
        expect(getReviewDeadlineStatus(SUBMITTED, 'poster', now, { otherName: 'Ray', escalatedAt })!.message).toBe(
          posterReviewDeadlineLine('Ray', deadline, now, escalated)
        );
        expect(getReviewDeadlineStatus(SUBMITTED, 'hunter', now, { otherName: 'Lee', escalatedAt })!.message).toBe(
          reviewDeadlineLine('Lee', deadline, now, escalated)
        );
      }
    }
  });

  it('never promises automatic payment (Phase A is human review)', () => {
    for (const viewer of ['poster', 'hunter'] as const) {
      for (const now of [during, after]) {
        expect(getReviewDeadlineStatus(SUBMITTED, viewer, now)!.message).not.toMatch(/automatic|auto-?release|paid automatically/i);
      }
    }
  });

  it('is null with no submission timestamp', () => {
    expect(getReviewDeadlineStatus(null, 'poster', during)).toBeNull();
  });
});

describe('resolveBountyLifecycle — review window', () => {
  const inProgress = { id: 'b1', status: 'in_progress', amount: 50, accepted_by: 'h1' };
  const during = new Date(SUBMITTED.getTime() + 30 * HOUR);
  const after = new Date(SUBMITTED.getTime() + 73 * HOUR);

  const poster = (now: Date) =>
    resolveBountyLifecycle({
      bounty: inProgress, role: 'poster', submissionStatus: 'pending',
      submittedAt: SUBMITTED.toISOString(), now,
    });
  const hunter = (now: Date) =>
    resolveBountyLifecycle({
      bounty: inProgress, role: 'hunter', viewerId: 'h1', requestStatus: 'accepted',
      submissionStatus: 'pending', submissionIsMine: true,
      submittedAt: SUBMITTED.toISOString(), now,
    });

  it('both sides see the same deadline', () => {
    const p = poster(during);
    const h = hunter(during);
    expect(p.reviewDeadline).toBe(h.reviewDeadline);
    expect(p.reviewDeadline).toBe(new Date(SUBMITTED.getTime() + 72 * HOUR).toISOString());
    expect(p.nextStep).toMatch(/^You have until Friday at 3:00 pm to check your helper's work/);
    expect(h.nextStep).toMatch(/^The poster has until Friday at 3:00 pm to check your work/);
    expect(p.waitingOn).toBe('you');
    expect(h.waitingOn).toBe('other');
  });

  it('after the window the hunter waits on support; the poster can still act', () => {
    const p = poster(after);
    const h = hunter(after);
    expect(h.waitingOn).toBe('support');
    expect(h.headline).toBe('Submitted — Bounty is reviewing');
    expect(p.waitingOn).toBe('you');
    expect(p.primaryAction?.key).toBe('review_submission');
    expect(p.tone).toBe('warning');
  });

  it('the poster can report a problem from review', () => {
    const p = poster(during);
    expect(p.secondaryActions.find((a) => a.key === 'open_dispute')?.label).toBe('Report a problem');
  });

  it('without a submission timestamp the copy falls back and no deadline is claimed', () => {
    const p = resolveBountyLifecycle({ bounty: inProgress, role: 'poster', submissionStatus: 'pending' });
    expect(p.reviewDeadline ?? null).toBeNull();
    expect(p.nextStep).toMatch(/^Approve it to release \$50/);
  });

  it('no deadline once the work is no longer pending', () => {
    const p = resolveBountyLifecycle({
      bounty: inProgress, role: 'poster', submissionStatus: 'revision_requested',
      submittedAt: SUBMITTED.toISOString(), now: after,
    });
    expect(p.reviewDeadline ?? null).toBeNull();
  });

  it('an open dispute outranks the deadline', () => {
    const p = resolveBountyLifecycle({
      bounty: inProgress, role: 'poster', submissionStatus: 'pending', hasDispute: true,
      submittedAt: SUBMITTED.toISOString(), now: after,
    });
    expect(p.headline).toBe('Dispute under review');
    expect(p.reviewDeadline ?? null).toBeNull();
  });
});

describe('resolveBountyLifecycle — poster recourse while the hunter works (T22)', () => {
  it('offers "Report a problem", never a poster cancel', () => {
    const s = resolveBountyLifecycle({
      bounty: { id: 'b1', status: 'in_progress', amount: 50, accepted_by: 'h1' },
      role: 'poster',
    });
    const keys = [s.primaryAction?.key, ...s.secondaryActions.map((a) => a.key)];
    expect(keys).not.toContain('cancel_bounty');
    expect(s.secondaryActions.find((a) => a.key === 'open_dispute')?.label).toBe('Report a problem');
  });

  it('the hunter keeps their own cancellation route', () => {
    const s = resolveBountyLifecycle({
      bounty: { id: 'b1', status: 'in_progress', amount: 50, accepted_by: 'h1' },
      role: 'hunter', viewerId: 'h1', requestStatus: 'accepted',
    });
    expect(s.secondaryActions.map((a) => a.key)).toContain('cancel_bounty');
  });
});
