import type { Bounty } from '../services/database.types';
import { formatScheduleDescription } from './schedule-utils';

type JobWhenFields = Pick<
  Bounty,
  | 'schedule_type'
  | 'start_date'
  | 'end_date'
  | 'latest_arrival_time'
  | 'duration_minutes'
  | 'conditional_end_note'
  | 'timeline'
>;

/**
 * When the job happens, in words, for every page that shows a job: the feed's
 * detail sheet, the shared page, both people's job pages, their chat and My
 * Jobs. One function, so both sides read the same words.
 *
 * The composer writes the structured schedule columns, so they win. The
 * free-text `timeline` is only for rows posted before them (new rows store '').
 */
export function describeJobWhen(
  bounty: { [K in keyof JobWhenFields]?: JobWhenFields[K] | null } | null | undefined
): string | null {
  if (!bounty) return null;
  if (bounty.schedule_type) {
    const summary = formatScheduleDescription({
      type: bounty.schedule_type,
      startDate: bounty.start_date ?? undefined,
      endDate: bounty.end_date ?? undefined,
      latestArrivalTime: bounty.latest_arrival_time ?? undefined,
      durationMinutes: bounty.duration_minutes ?? undefined,
      conditionalEndNote: bounty.conditional_end_note ?? undefined,
    });
    // Its answer when nothing was set is not a time.
    if (summary && summary !== 'No schedule set') return summary;
  }
  return bounty.timeline?.trim() || null;
}
