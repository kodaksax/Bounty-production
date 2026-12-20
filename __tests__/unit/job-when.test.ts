/**
 * The job's time after the feed card (#1166).
 *
 * The composer stores a structured schedule and an empty `timeline`. Every
 * page after the feed read only `timeline`, so no new job showed its time to
 * the helper who was hired for it, or to the poster.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describeJobWhen } from '../../lib/utils/job-when';
import { formatScheduleDescription, schedulePresetToDates } from '../../lib/utils/schedule-utils';

describe('describeJobWhen', () => {
  it('uses the structured schedule the composer writes', () => {
    expect(describeJobWhen({ schedule_type: 'asap', timeline: '' })).toBe('Needed ASAP');
    expect(describeJobWhen({ schedule_type: 'flexible', timeline: '' })).toBe('Flexible schedule');
  });

  it('says the same words as the schedule sentence, nulls and all', () => {
    const { startDate, endDate } = schedulePresetToDates('tomorrow');
    expect(
      describeJobWhen({
        schedule_type: 'scheduled',
        start_date: startDate,
        end_date: endDate,
        latest_arrival_time: null,
        duration_minutes: null,
        conditional_end_note: null,
        timeline: '',
      })
    ).toBe(formatScheduleDescription({ type: 'scheduled', startDate, endDate }));
  });

  it('prefers the schedule over an old free-text timeline', () => {
    expect(describeJobWhen({ schedule_type: 'asap', timeline: 'Sometime next week' })).toBe('Needed ASAP');
  });

  it('falls back to the free-text timeline for rows posted before the schedule existed', () => {
    expect(describeJobWhen({ timeline: '  Saturday morning  ' })).toBe('Saturday morning');
    expect(describeJobWhen({ schedule_type: null, timeline: 'Saturday morning' })).toBe('Saturday morning');
  });

  it('says nothing rather than a placeholder when there is no time at all', () => {
    expect(describeJobWhen({ timeline: '' })).toBeNull();
    expect(describeJobWhen({ schedule_type: 'scheduled', timeline: '' })).toBeNull();
    expect(describeJobWhen({})).toBeNull();
    expect(describeJobWhen(null)).toBeNull();
  });
});

/**
 * `timeline` is empty on every new job, so a page that reads it directly
 * shows no time. Every page goes through describeJobWhen instead.
 */
describe('no page reads the old free-text timeline on its own', () => {
  const pages = [
    'components/bountydetailmodal.tsx',
    'app/bounty/[id]/public.tsx',
    'app/in-progress/[bountyId]/hunter/work-in-progress.tsx',
    'app/postings/[bountyId]/index.tsx',
    'app/tabs/bounty-thread/[bountyId].tsx',
    'components/bounty-inbox/interactive-message-card.tsx',
    'components/my-jobs/featured-job-card.tsx',
  ];
  it.each(pages)('%s', (file) => {
    const src = readFileSync(join(__dirname, '../..', file), 'utf8');
    expect(src).toContain('describeJobWhen(');
    expect(src).not.toMatch(/bounty\??\.timeline/);
  });
});
