/**
 * @fileoverview Utilities for formatting and reasoning about bounty schedules.
 *
 * These helpers turn structured schedule data into human-readable labels and
 * chips suitable for bounty cards, detail views, and notifications.
 */

import type { BountySchedule } from '../types';

// ─── Duration helpers ────────────────────────────────────────────────────────

/** Standard duration presets (minutes → label). */
export const DURATION_PRESETS: { minutes: number; label: string }[] = [
  { minutes: 30, label: '< 1 hr' },
  { minutes: 60, label: '1 hr' },
  { minutes: 120, label: '2 hrs' },
  { minutes: 240, label: '4 hrs' },
  { minutes: 480, label: 'Half day' },
  { minutes: 960, label: 'Full day' },
  { minutes: 1440, label: 'Multi-day' },
];

/** Returns a short human-readable duration string from minutes. */
export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 120) return '~1 hr';
  if (minutes < 480) return `~${Math.round(minutes / 60)} hrs`;
  if (minutes < 960) return 'Half day';
  if (minutes < 1440) return 'Full day';
  return `${Math.round(minutes / 1440)}d+`;
}

// ─── Date helpers ────────────────────────────────────────────────────────────

export function isToday(date: Date): boolean {
  const now = new Date();
  return (
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  );
}

export function isTomorrow(date: Date): boolean {
  const tom = new Date();
  tom.setDate(tom.getDate() + 1);
  return (
    date.getFullYear() === tom.getFullYear() &&
    date.getMonth() === tom.getMonth() &&
    date.getDate() === tom.getDate()
  );
}

/**
 * Returns true when `date` falls within the next 7 days from now (inclusive).
 * This is an approximate "this week" check using the device's local time.
 * It does not align to calendar week boundaries (Sun–Sat or Mon–Sun).
 */
function isThisWeek(date: Date): boolean {
  const now = new Date();
  const diffDays = (date.getTime() - now.getTime()) / (1000 * 60 * 60 * 24);
  return diffDays >= 0 && diffDays <= 7;
}

/** Format a date as "Wed, Jul 4" or "Wed, Jul 4, 9 PM" depending on whether time matters. */
function formatDateShort(iso: string, includeTime = false): string {
  const d = new Date(iso);
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const monthNames = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  const base = `${dayNames[d.getDay()]}, ${monthNames[d.getMonth()]} ${d.getDate()}`;
  if (!includeTime) return base;
  const hours = d.getHours();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  const displayHour = hours % 12 === 0 ? 12 : hours % 12;
  const minutes = d.getMinutes();
  const timeStr =
    minutes === 0
      ? `${displayHour} ${ampm}`
      : `${displayHour}:${String(minutes).padStart(2, '0')} ${ampm}`;
  return `${base}, ${timeStr}`;
}

/** Format a time-only portion of an ISO date string (e.g. "7 PM", "9:30 AM"). */
export function formatTimeOnly(iso: string): string {
  const d = new Date(iso);
  const hours = d.getHours();
  const ampm = hours >= 12 ? 'PM' : 'AM';
  const displayHour = hours % 12 === 0 ? 12 : hours % 12;
  const minutes = d.getMinutes();
  return minutes === 0
    ? `${displayHour} ${ampm}`
    : `${displayHour}:${String(minutes).padStart(2, '0')} ${ampm}`;
}

// ─── What the poster chose ───────────────────────────────────────────────────

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** 9:00:00 AM to 11:59:59 PM, the hours a day choice is stored with (schedulePresetToDates). */
const DAY_CHOICE_MS = 53_999_000;

/**
 * The days a poster chose, or null when both ends are times someone set.
 *
 * The composer asks for days, never hours: "Tomorrow", "This weekend", a date
 * in the calendar. The hours stored with them are filler, 9 AM to 11:59:59 PM
 * for the day choices and, for a calendar date (a start with no end), whatever
 * the clock said when they tapped. Printed as times they told the helper
 * "Starts Sun, Dec 20, 3:47 PM", which nobody had said. Only jobs from before
 * August 2026, when the composer had a clock, hold two real times.
 */
function chosenDays(startDate: string, endDate?: string | null): { first: Date; last: Date } | null {
  const first = new Date(startDate);
  if (!endDate) return { first, last: first };
  // Told apart by its length, not by the clock: on a phone three hours west
  // the same window reads 6 AM to 8:59 PM. A clock change inside it moves it
  // by an hour.
  const span = new Date(endDate).getTime() - first.getTime();
  const extraDays = Math.floor(span / DAY_MS);
  const drift = Math.abs(span - extraDays * DAY_MS - DAY_CHOICE_MS);
  if (!(span > 0) || (drift !== 0 && drift !== HOUR_MS)) return null;
  const last = new Date(first);
  last.setDate(last.getDate() + extraDays);
  return { first, last };
}

/** "Today", "Tomorrow", "Sat, Dec 19", "Sat, Dec 19 to Sun, Dec 20". */
function describeDays({ first, last }: { first: Date; last: Date }): string {
  const name = (d: Date) => (isToday(d) ? 'Today' : isTomorrow(d) ? 'Tomorrow' : formatDateShort(d.toISOString()));
  if (first.toDateString() === last.toDateString()) return name(first);
  const until = name(last);
  return `${name(first)} to ${isToday(last) || isTomorrow(last) ? until.toLowerCase() : until}`;
}

// ─── Deadline helpers ────────────────────────────────────────────────────────

/**
 * True when a bounty's hard deadline (`end_date`) has passed while it's still
 * in an active status (open/in_progress) — i.e. it expired without being
 * completed or cancelled.
 */
export function isBountyDeadlinePassed(bounty: {
  status?: string | null;
  end_date?: string | null;
}): boolean {
  return (
    (bounty.status === 'open' || bounty.status === 'in_progress') &&
    !!bounty.end_date &&
    new Date(bounty.end_date).getTime() <= Date.now()
  );
}

/** The schedule fields a composer draft holds. */
export interface DraftSchedule {
  scheduleType?: 'asap' | 'scheduled' | 'flexible';
  startDate?: string;
  endDate?: string;
  latestArrivalTime?: string;
  conditionalEndNote?: string;
}

/**
 * True when the time a draft was saved with has gone by: its deadline passed,
 * or, for a calendar date (a start with no end), that day is over.
 */
export function isDraftSchedulePast(draft: DraftSchedule, now: Date = new Date()): boolean {
  if (draft.endDate) return new Date(draft.endDate).getTime() <= now.getTime();
  if (!draft.startDate || draft.scheduleType === 'asap') return false;
  const endOfDay = new Date(draft.startDate);
  endOfDay.setHours(23, 59, 59, 999);
  return endOfDay.getTime() < now.getTime();
}

/**
 * The draft without a time that has gone by.
 *
 * "Today" is stored as real dates, and a draft can wait for months: one saved
 * in August was posted on 2026-12-29 with its August deadline, so the feed hid
 * it from every hunter from the first second (#1350). Asking for the time
 * again is honest; guessing a new one is not. Returns the same object when
 * there is nothing to clear.
 */
export function withoutPastSchedule<T extends DraftSchedule>(draft: T, now: Date = new Date()): T {
  if (!isDraftSchedulePast(draft, now)) return draft;
  return {
    ...draft,
    scheduleType: undefined,
    startDate: undefined,
    endDate: undefined,
    latestArrivalTime: undefined,
    conditionalEndNote: undefined,
  };
}

// ─── Chip / badge helpers ────────────────────────────────────────────────────

export type ScheduleChipVariant = 'urgent' | 'warning' | 'normal' | 'muted';

export interface ScheduleChip {
  /** Short label shown on the card chip (e.g. "ASAP", "Due Today", "Jul 4"). */
  label: string;
  /** Emoji/icon prefix suitable for display before the label. */
  icon: string;
  /** Color variant driving the chip's background and text color. */
  variant: ScheduleChipVariant;
}

/**
 * Returns a chip descriptor for the time information on a bounty card.
 * Falls back gracefully when schedule data is partial or absent.
 */
export function getScheduleChip(
  scheduleType?: 'asap' | 'scheduled' | 'flexible' | null,
  startDate?: string | null,
  endDate?: string | null,
  durationMinutes?: number | null
): ScheduleChip | null {
  // ASAP — highest urgency
  if (scheduleType === 'asap') {
    return { label: 'ASAP', icon: '🔴', variant: 'urgent' };
  }

  // Flexible — lowest urgency
  if (scheduleType === 'flexible') {
    if (durationMinutes) {
      return { label: formatDuration(durationMinutes), icon: '⏱', variant: 'muted' };
    }
    return { label: 'Flexible', icon: '📅', variant: 'muted' };
  }

  // Scheduled — use start/end dates to derive urgency
  if (scheduleType === 'scheduled') {
    // End date drives urgency
    if (endDate) {
      const end = new Date(endDate);
      const now = new Date();
      const minsUntilEnd = (end.getTime() - now.getTime()) / 60000;

      if (minsUntilEnd < 0) {
        // Already expired — shouldn't appear in feed but handle gracefully
        return { label: 'Expired', icon: '⌛', variant: 'muted' };
      }
      if (minsUntilEnd < 120) {
        // Under 2 hours remaining
        const hrs = Math.round(minsUntilEnd / 60);
        const mins = Math.round(minsUntilEnd);
        const timeLeft = hrs >= 1 ? `${hrs}h left` : `${mins}m left`;
        return { label: timeLeft, icon: '⏳', variant: 'urgent' };
      }
      if (isToday(end)) {
        return { label: 'Due Today', icon: '🟠', variant: 'warning' };
      }
      if (isTomorrow(end)) {
        return { label: 'Due Tomorrow', icon: '🟡', variant: 'normal' };
      }
    }

    // Start date
    if (startDate) {
      const start = new Date(startDate);
      const now = new Date();
      const minsUntilStart = (start.getTime() - now.getTime()) / 60000;

      // Days were chosen, not an hour, so once the first one comes there is
      // no start time to count down to: say the day, or the last of them.
      const days = chosenDays(startDate, endDate);
      if (days && (isToday(days.first) || minsUntilStart < 0)) {
        if (isToday(days.last)) return { label: 'Today', icon: '🟠', variant: 'warning' };
        if (days.last.getTime() > now.getTime()) {
          return { label: `By ${formatDateShort(days.last.toISOString())}`, icon: '📅', variant: 'normal' };
        }
      }

      if (!days && minsUntilStart > 0 && minsUntilStart < 60) {
        return { label: 'Starting Soon', icon: '⚡', variant: 'warning' };
      }
      if (minsUntilStart >= 0) {
        if (isToday(start)) {
          return { label: `Starts ${formatTimeOnly(startDate)}`, icon: '⏰', variant: 'normal' };
        }
        if (isTomorrow(start)) {
          return { label: 'Tomorrow', icon: '📅', variant: 'normal' };
        }
        if (isThisWeek(start)) {
          return { label: formatDateShort(startDate, false), icon: '📅', variant: 'normal' };
        }
        return { label: formatDateShort(startDate, false), icon: '📅', variant: 'muted' };
      }
    }

    // Only have schedule_type=scheduled but no dates — show duration if available
    if (durationMinutes) {
      return { label: formatDuration(durationMinutes), icon: '⌛', variant: 'muted' };
    }
  }

  // Legacy: is_time_sensitive only (no schedule_type yet)
  // Caller should handle this separately via the existing `is_time_sensitive` prop.

  return null;
}

/**
 * Returns a full human-readable schedule description for detail views.
 * More verbose than getScheduleChip.
 */
export function formatScheduleDescription(schedule: BountySchedule): string {
  const parts: string[] = [];

  switch (schedule.type) {
    case 'asap':
      parts.push('Needed ASAP');
      break;
    case 'flexible':
      parts.push('Flexible schedule');
      break;
    case 'scheduled': {
      const days = schedule.startDate ? chosenDays(schedule.startDate, schedule.endDate) : null;
      if (days) {
        parts.push(describeDays(days));
      } else if (schedule.startDate) {
        const start = new Date(schedule.startDate);
        if (isToday(start)) {
          parts.push(`Today at ${formatTimeOnly(schedule.startDate)}`);
        } else if (isTomorrow(start)) {
          parts.push(`Tomorrow at ${formatTimeOnly(schedule.startDate)}`);
        } else {
          const when = formatDateShort(schedule.startDate, true);
          parts.push(start.getTime() > Date.now() ? `Starts ${when}` : when);
        }
      }

      if (schedule.endDate && !days) {
        const end = new Date(schedule.endDate);
        if (isToday(end) && !schedule.startDate) {
          parts.push(`Due today by ${formatTimeOnly(schedule.endDate)}`);
        } else if (schedule.startDate) {
          // The day too, when it ends on another one.
          const sameDay = end.toDateString() === new Date(schedule.startDate).toDateString();
          parts.push(`until ${sameDay ? formatTimeOnly(schedule.endDate) : formatDateShort(schedule.endDate, true)}`);
        } else {
          parts.push(`Due by ${formatDateShort(schedule.endDate, true)}`);
        }
      }

      if (schedule.conditionalEndNote) {
        parts.push(`or ${schedule.conditionalEndNote}`);
      }
      break;
    }
  }

  if (schedule.latestArrivalTime) {
    parts.push(`Arrive by ${formatTimeOnly(schedule.latestArrivalTime)}`);
  }

  if (schedule.durationMinutes) {
    parts.push(formatDuration(schedule.durationMinutes));
  }

  return parts.join(' · ') || 'No schedule set';
}

/**
 * Converts a `BountyDraft`-level schedule preset key into an ISO start/end pair.
 * Used when the poster selects "Today", "Tomorrow", or "This Week".
 *
 * NOTE: Dates are computed in the device's local timezone (consistent with the
 * poster's intent — "Today" should mean today in their location). The resulting
 * ISO strings are serialized as UTC (via Date#toISOString) and do not include a
 * local timezone offset; downstream consumers should treat them as UTC.
 */
export function schedulePresetToDates(
  preset: 'today' | 'tomorrow' | 'this_week' | 'this_weekend',
  now: Date = new Date()
): {
  startDate: string;
  endDate: string;
} {
  if (preset === 'this_weekend') {
    // The coming Saturday 9 AM to Sunday 11:59 PM; on a weekend day, from
    // today. Day windows like 'today' and 'tomorrow'.
    const day = now.getDay(); // 0 = Sunday, 6 = Saturday
    const daysToStart = day === 6 || day === 0 ? 0 : 6 - day;
    const daysToSunday = day === 0 ? 0 : 7 - day;
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysToStart, 9, 0, 0);
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysToSunday, 23, 59, 59);
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  if (preset === 'today') {
    const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0);
    const end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59);
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  if (preset === 'tomorrow') {
    const day = new Date(now);
    day.setDate(day.getDate() + 1);
    const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9, 0, 0);
    const end = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 23, 59, 59);
    return { startDate: start.toISOString(), endDate: end.toISOString() };
  }

  // this_week: normalize start to 9 AM today for consistency with other presets
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0);
  const end = new Date(now);
  end.setDate(end.getDate() + 7);
  end.setHours(23, 59, 59, 0);
  return { startDate: start.toISOString(), endDate: end.toISOString() };
}

/** MaterialIcons glyph for a schedule chip, matched to how soon it is. */
export function scheduleChipIcon(
  variant: 'urgent' | 'warning' | 'normal' | 'muted'
): 'bolt' | 'schedule' | 'event' {
  if (variant === 'urgent') return 'bolt';
  if (variant === 'warning') return 'schedule';
  return 'event';
}
