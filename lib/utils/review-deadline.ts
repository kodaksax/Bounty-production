/**
 * The poster's review deadline for submitted work (trust-spine audit T6).
 *
 * The server owns the clock: `completion_submissions.submitted_at` is stamped
 * by the database on insert, and `fn_process_completion_review_window`
 * (supabase/migrations/20261002120100_review_window_and_recourse_queue.sql)
 * reminds the poster at +24h / +48h and hands the bounty to Bounty support at
 * +72h. This file only renders that deadline, so both sides read the same
 * sentence. The window's hours come from FOCUS_POLICY.reviewWindow, which must
 * equal completion_review_policy.window_hours; REVIEW_WINDOW_HOURS is the
 * server's default, used only while that value is unset.
 *
 * Phase A: support reviews an overdue submission; nothing is released
 * automatically. Do not promise automatic payment in this copy.
 */

import { FOCUS_POLICY } from '../constants/focus-policy';
import { REVIEW_WINDOW_ENABLED } from '../feature-flags';
import { firstName } from '../my-jobs/format';

export const REVIEW_WINDOW_HOURS = 72;

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** submitted_at + the review window, or null when there is no usable timestamp. */
export function getReviewDeadline(submittedAt: string | Date | null | undefined): Date | null {
  if (!submittedAt) return null;
  const start = submittedAt instanceof Date ? submittedAt : new Date(submittedAt);
  if (Number.isNaN(start.getTime())) return null;
  const hours = FOCUS_POLICY.reviewWindow ?? REVIEW_WINDOW_HOURS;
  return new Date(start.getTime() + hours * 60 * 60 * 1000);
}

function startOfDay(d: Date): number {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** "3:00 pm", the same clock the job pages use (formatClock in poster-stage-copy). */
function clock(d: Date): string {
  const h = d.getHours();
  const m = d.getMinutes();
  return `${h % 12 === 0 ? 12 : h % 12}:${m < 10 ? '0' : ''}${m} ${h < 12 ? 'am' : 'pm'}`;
}

/**
 * The deadline's day, either side of now: "today", "tomorrow", "Friday",
 * "yesterday", "last Friday", or "Oct 9" beyond a week. Device-local time.
 * (formatJobDay in lib/my-jobs/format.ts only looks back, so it would call a
 * deadline three days away "today".)
 */
export function reviewDeadlineDay(deadline: Date, now: Date = new Date()): string {
  const days = Math.round((startOfDay(deadline) - startOfDay(now)) / DAY_MS);
  if (days === 0) return 'today';
  if (days === 1) return 'tomorrow';
  if (days === -1) return 'yesterday';
  if (days > 1 && days < 7) return WEEKDAYS[deadline.getDay()];
  if (days < -1 && days > -7) return `last ${WEEKDAYS[deadline.getDay()]}`;
  return `${MONTHS[deadline.getMonth()]} ${deadline.getDate()}`;
}

/** "today at 3:00 pm", "tomorrow at 9:05 am", "Friday at 3:00 pm", … */
export function formatReviewDeadline(deadline: Date, now: Date = new Date()): string {
  return `${reviewDeadlineDay(deadline, now)} at ${clock(deadline)}`;
}

/**
 * THE deadline sentence, for every screen that shows it (the job pages, the
 * review screen, the lifecycle's next step), so the same deadline never reads
 * two ways (E2E-17 review). Says only what fn_process_completion_review_window
 * does: at the deadline a person at Bounty takes it over; nothing is approved,
 * paid or refunded by itself, and the poster can still decide.
 *
 * Past the deadline it says a person "is looking" only once the server has
 * escalated (completion_submissions.review_escalated_at). Until its 15-minute
 * cron does that, it says a person "will look at it soon".
 *
 * `otherName` is the other person's name (the helper for the poster, the
 * poster for the helper); only its first word is used.
 */
export function reviewDeadlineSentence(args: {
  viewer: 'poster' | 'hunter';
  otherName: string | null | undefined;
  deadline: Date;
  escalated?: boolean;
  now?: Date;
}): string {
  const now = args.now ?? new Date();
  const when = formatReviewDeadline(args.deadline, now);
  const first = firstName(args.otherName);
  const overdue = now.getTime() >= args.deadline.getTime();
  if (args.viewer === 'poster') {
    const helpers = first ? `${first}'s` : "your helper's";
    if (!overdue) {
      return `You have until ${when} to check ${helpers} work. If you don't answer by then, a person at Bounty will look at it.`;
    }
    const person = args.escalated ? 'a person at Bounty is looking at it' : 'a person at Bounty will look at it soon';
    return `You didn't answer by ${when}, so ${person}. You can still approve the work or ask for a change.`;
  }
  const Poster = first ?? 'The poster';
  const poster = first ?? 'the poster';
  if (!overdue) {
    return `${Poster} has until ${when} to check your work. If ${poster} doesn't answer by then, a person at Bounty will look at it.`;
  }
  const person = args.escalated ? 'a person at Bounty is looking at your work' : 'a person at Bounty will look at your work soon';
  return `${Poster} didn't answer by ${when}, so ${person}. ${Poster} can still approve it.`;
}

export interface ReviewDeadlineStatus {
  deadline: Date;
  /** Past the window: Bounty support is reviewing. */
  overdue: boolean;
  /** The sentence to show this viewer. */
  message: string;
}

/**
 * The deadline sentence for one viewer. Returns null when there is no pending
 * submission timestamp to measure from, and always while REVIEW_WINDOW_ENABLED
 * is off: the window's migrations are not live, so nobody would review
 * overdue work and the sentence would be a promise the product doesn't keep.
 * Callers already render nothing for null.
 */
export function getReviewDeadlineStatus(
  submittedAt: string | Date | null | undefined,
  viewer: 'poster' | 'hunter',
  now: Date = new Date(),
  opts: { otherName?: string | null; escalatedAt?: string | null } = {}
): ReviewDeadlineStatus | null {
  if (!REVIEW_WINDOW_ENABLED) return null;
  const deadline = getReviewDeadline(submittedAt);
  if (!deadline) return null;
  const overdue = now.getTime() >= deadline.getTime();
  const message = reviewDeadlineSentence({
    viewer,
    otherName: opts.otherName,
    deadline,
    escalated: !!opts.escalatedAt,
    now,
  });
  return { deadline, overdue, message };
}
