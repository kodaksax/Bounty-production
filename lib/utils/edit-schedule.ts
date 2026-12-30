/**
 * The "When" part of editing a posted job: what the form shows selected, and
 * what a choice saves. The same choices and stored values as the composer
 * (app/screens/CreateBounty/quick/StepWhen.tsx), so a job edited here reads
 * and sorts like one posted there.
 */
import type { Bounty } from '../services/database.types';
import { isDraftSchedulePast, isToday, isTomorrow, schedulePresetToDates } from './schedule-utils';

export type WhenChoice = 'asap' | 'today' | 'tomorrow' | 'custom' | 'flexible';

export interface EditSchedule {
  scheduleType?: 'asap' | 'scheduled' | 'flexible';
  startDate?: string;
  endDate?: string;
}

type ScheduleColumns = {
  [K in 'schedule_type' | 'start_date' | 'end_date']?: Bounty[K] | null;
};

export function scheduleOfBounty(bounty: ScheduleColumns): EditSchedule {
  return {
    scheduleType: bounty.schedule_type ?? undefined,
    startDate: bounty.start_date ?? undefined,
    endDate: bounty.end_date ?? undefined,
  };
}

/** The choice to show selected, or null when none was made or its time has gone by. */
export function whenChoiceOf(schedule: EditSchedule, now: Date = new Date()): WhenChoice | null {
  if (isDraftSchedulePast(schedule, now)) return null;
  if (schedule.scheduleType !== 'scheduled') return schedule.scheduleType ?? null;
  if (!schedule.startDate) return 'custom';
  const start = new Date(schedule.startDate);
  // More than one day ("This weekend") is neither Today nor Tomorrow.
  const oneDay = !schedule.endDate || new Date(schedule.endDate).toDateString() === start.toDateString();
  if (oneDay && isToday(start)) return 'today';
  if (oneDay && isTomorrow(start)) return 'tomorrow';
  return 'custom';
}

/** The schedule a tap stands for. A calendar date is `scheduleForDate`. */
export function scheduleForChoice(choice: Exclude<WhenChoice, 'custom'>, now: Date = new Date()): EditSchedule {
  if (choice === 'asap' || choice === 'flexible') return { scheduleType: choice };
  return { scheduleType: 'scheduled', ...schedulePresetToDates(choice, now) };
}

export function scheduleForDate(date: Date): EditSchedule {
  return { scheduleType: 'scheduled', startDate: date.toISOString() };
}

/**
 * The columns a new time saves. The old arrive-by and end note belonged to the
 * old time, so they go. `expiry_notified_at` is what stops a second "The time
 * you set has passed" notice: cleared, so a new time that passes is told too.
 */
export function scheduleUpdates(schedule: EditSchedule): Partial<Bounty> {
  return {
    schedule_type: schedule.scheduleType ?? null,
    start_date: schedule.startDate ?? null,
    end_date: schedule.endDate ?? null,
    latest_arrival_time: null,
    conditional_end_note: null,
    is_time_sensitive: schedule.scheduleType === 'asap',
    expiry_notified_at: null,
  } as unknown as Partial<Bounty>;
}
