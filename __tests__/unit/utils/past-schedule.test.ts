/**
 * #1350: a draft saved with "Today" in August was posted in December with its
 * August deadline, and the feed hid it from every hunter.
 */
import {
  isDraftSchedulePast,
  schedulePresetToDates,
  withoutPastSchedule,
} from '../../../lib/utils/schedule-utils';
import {
  scheduleForChoice,
  scheduleForDate,
  scheduleOfBounty,
  scheduleUpdates,
  whenChoiceOf,
} from '../../../lib/utils/edit-schedule';

const AUGUST = new Date(2026, 7, 12, 10, 0, 0);
const DECEMBER = new Date(2026, 11, 29, 7, 54, 0);

describe('withoutPastSchedule', () => {
  it('drops a time that has gone by and keeps the rest of the draft', () => {
    const draft = { title: 'Garden work', amount: 100, scheduleType: 'scheduled' as const, ...schedulePresetToDates('today', AUGUST) };
    const next = withoutPastSchedule(draft, DECEMBER);
    expect(next).toMatchObject({ title: 'Garden work', amount: 100 });
    expect([next.scheduleType, next.startDate, next.endDate]).toEqual([undefined, undefined, undefined]);
  });

  it('returns the same draft while its time is still ahead, or has no date', () => {
    const today = { scheduleType: 'scheduled' as const, ...schedulePresetToDates('today', DECEMBER) };
    const asap = { scheduleType: 'asap' as const };
    const flexible = { scheduleType: 'flexible' as const };
    const none = {};
    for (const draft of [today, asap, flexible, none]) expect(withoutPastSchedule(draft, DECEMBER)).toBe(draft);
  });

  it('a calendar date (no end) lasts through its own day', () => {
    const picked = { scheduleType: 'scheduled' as const, startDate: new Date(2026, 11, 29, 6, 0, 0).toISOString() };
    expect(isDraftSchedulePast(picked, DECEMBER)).toBe(false);
    expect(isDraftSchedulePast(picked, new Date(2026, 11, 30, 0, 0, 1))).toBe(true);
  });
});

describe('the edit form\'s "When"', () => {
  it('reads back what each choice saved', () => {
    const now = new Date();
    for (const choice of ['asap', 'today', 'tomorrow', 'flexible'] as const) {
      expect(whenChoiceOf(scheduleForChoice(choice, now), now)).toBe(choice);
    }
    const inTenDays = new Date(now.getTime() + 10 * 86_400_000);
    expect(whenChoiceOf(scheduleForDate(inTenDays), now)).toBe('custom');
  });

  it('shows nothing chosen once the time has passed', () => {
    const passed = scheduleOfBounty({ schedule_type: 'scheduled', start_date: '2020-01-01T09:00:00Z', end_date: '2020-01-02T05:59:59Z' });
    expect(whenChoiceOf(passed)).toBeNull();
  });

  it('a weekend is not "Today" on its Saturday', () => {
    const saturday = new Date(2027, 0, 2, 8, 0, 0);
    jest.useFakeTimers({ now: saturday });
    try {
      expect(whenChoiceOf({ scheduleType: 'scheduled', ...schedulePresetToDates('this_weekend', saturday) }, saturday)).toBe('custom');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a new time clears what belonged to the old one, and lets its own expiry be told', () => {
    expect(scheduleUpdates({ scheduleType: 'asap' })).toEqual({
      schedule_type: 'asap',
      start_date: null,
      end_date: null,
      latest_arrival_time: null,
      conditional_end_note: null,
      is_time_sensitive: true,
      expiry_notified_at: null,
    });
    expect(scheduleUpdates(scheduleForChoice('today'))).toMatchObject({ schedule_type: 'scheduled', is_time_sensitive: false });
  });
});
