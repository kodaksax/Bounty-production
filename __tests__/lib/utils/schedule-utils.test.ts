import type { BountySchedule } from '../../../lib/types';
import {
    DURATION_PRESETS,
    formatDuration,
    formatScheduleDescription,
    formatTimeOnly,
    getScheduleChip,
    schedulePresetToDates,
} from '../../../lib/utils/schedule-utils';

/**
 * Fixed reference "now": Saturday, July 4 2026, 10:00 local time.
 * All relative-time assertions are computed against this instant so the
 * suite is deterministic regardless of the machine's clock.
 */
const NOW = new Date(2026, 6, 4, 10, 0, 0);

/** Build a local ISO string for the given components (month is 0-based). */
const iso = (y: number, mo: number, d: number, h: number, mi = 0): string =>
  new Date(y, mo, d, h, mi, 0).toISOString();

beforeAll(() => {
  jest.useFakeTimers();
  jest.setSystemTime(NOW);
});

afterAll(() => {
  jest.useRealTimers();
});

describe('DURATION_PRESETS', () => {
  test('is a non-empty, ascending list of presets', () => {
    expect(DURATION_PRESETS.length).toBeGreaterThan(0);
    for (let i = 1; i < DURATION_PRESETS.length; i++) {
      expect(DURATION_PRESETS[i].minutes).toBeGreaterThan(DURATION_PRESETS[i - 1].minutes);
    }
    // Every preset carries a human label
    DURATION_PRESETS.forEach(p => expect(typeof p.label).toBe('string'));
  });
});

describe('formatDuration', () => {
  test('renders minutes under an hour', () => {
    expect(formatDuration(5)).toBe('5 min');
    expect(formatDuration(30)).toBe('30 min');
    expect(formatDuration(59)).toBe('59 min');
  });

  test('renders ~1 hr between 60 and 119 minutes', () => {
    expect(formatDuration(60)).toBe('~1 hr');
    expect(formatDuration(119)).toBe('~1 hr');
  });

  test('renders rounded hours between 2 and 8 hours', () => {
    expect(formatDuration(120)).toBe('~2 hrs');
    expect(formatDuration(240)).toBe('~4 hrs');
    expect(formatDuration(479)).toBe('~8 hrs');
  });

  test('renders half day and full day bands', () => {
    expect(formatDuration(480)).toBe('Half day');
    expect(formatDuration(959)).toBe('Half day');
    expect(formatDuration(960)).toBe('Full day');
    expect(formatDuration(1439)).toBe('Full day');
  });

  test('renders multi-day durations', () => {
    expect(formatDuration(1440)).toBe('1d+');
    expect(formatDuration(2880)).toBe('2d+');
  });
});

describe('formatTimeOnly', () => {
  test('formats on-the-hour times without minutes', () => {
    expect(formatTimeOnly(iso(2026, 6, 4, 19, 0))).toBe('7 PM');
    expect(formatTimeOnly(iso(2026, 6, 4, 9, 0))).toBe('9 AM');
  });

  test('formats times with zero-padded minutes', () => {
    expect(formatTimeOnly(iso(2026, 6, 4, 9, 5))).toBe('9:05 AM');
    expect(formatTimeOnly(iso(2026, 6, 4, 19, 30))).toBe('7:30 PM');
  });

  test('handles midnight and noon boundaries', () => {
    expect(formatTimeOnly(iso(2026, 6, 4, 0, 0))).toBe('12 AM');
    expect(formatTimeOnly(iso(2026, 6, 4, 12, 0))).toBe('12 PM');
  });
});

describe('getScheduleChip', () => {
  test('returns null when schedule type is absent', () => {
    expect(getScheduleChip(undefined)).toBeNull();
    expect(getScheduleChip(null)).toBeNull();
  });

  test('ASAP is the highest-urgency chip', () => {
    expect(getScheduleChip('asap')).toEqual({ label: 'ASAP', icon: '🔴', variant: 'urgent' });
  });

  test('flexible falls back to a duration hint or a generic label', () => {
    expect(getScheduleChip('flexible', null, null, 240)).toEqual({
      label: '~4 hrs',
      icon: '⏱',
      variant: 'muted',
    });
    expect(getScheduleChip('flexible')).toEqual({
      label: 'Flexible',
      icon: '📅',
      variant: 'muted',
    });
  });

  describe('scheduled — end date drives urgency', () => {
    test('past end date renders as expired', () => {
      const chip = getScheduleChip('scheduled', null, iso(2026, 6, 4, 9, 0));
      expect(chip).toEqual({ label: 'Expired', icon: '⌛', variant: 'muted' });
    });

    test('under 2 hours remaining shows hours left', () => {
      const chip = getScheduleChip('scheduled', null, iso(2026, 6, 4, 11, 0));
      expect(chip).toEqual({ label: '1h left', icon: '⏳', variant: 'urgent' });
    });

    test('under 30 minutes remaining shows minutes left', () => {
      const chip = getScheduleChip('scheduled', null, iso(2026, 6, 4, 10, 20));
      expect(chip).toEqual({ label: '20m left', icon: '⏳', variant: 'urgent' });
    });

    test('due later today shows a warning chip', () => {
      const chip = getScheduleChip('scheduled', null, iso(2026, 6, 4, 22, 0));
      expect(chip).toEqual({ label: 'Due Today', icon: '🟠', variant: 'warning' });
    });

    test('due tomorrow shows a normal chip', () => {
      const chip = getScheduleChip('scheduled', null, iso(2026, 6, 5, 15, 0));
      expect(chip).toEqual({ label: 'Due Tomorrow', icon: '🟡', variant: 'normal' });
    });
  });

  describe('scheduled — start date drives labeling when no end urgency', () => {
    // Two real times: only jobs from when the composer had a clock.
    test('a start time within the hour is a warning', () => {
      const chip = getScheduleChip('scheduled', iso(2026, 6, 4, 10, 30), iso(2026, 6, 8, 17, 0));
      expect(chip).toEqual({ label: 'Starting Soon', icon: '⚡', variant: 'warning' });
    });

    test('a start time later today is shown', () => {
      const chip = getScheduleChip('scheduled', iso(2026, 6, 4, 14, 0), iso(2026, 6, 8, 17, 0));
      expect(chip).toEqual({ label: 'Starts 2 PM', icon: '⏰', variant: 'normal' });
    });

    // A date from the calendar carries the clock time of the tap, so the card
    // said "Starts 3:47 PM" on the day, and nothing once that minute passed.
    test.each([
      ['before the hour of the tap', iso(2026, 6, 4, 15, 47)],
      ['within the hour of it', iso(2026, 6, 4, 10, 30)],
      ['after it', iso(2026, 6, 4, 8, 12)],
    ])('a calendar date says Today all day: %s', (_name, startDate) => {
      expect(getScheduleChip('scheduled', startDate)).toEqual({ label: 'Today', icon: '🟠', variant: 'warning' });
    });

    test('a calendar date that has passed has no chip', () => {
      expect(getScheduleChip('scheduled', iso(2026, 6, 3, 15, 47))).toBeNull();
    });

    // "Any day this week" stores 9 AM today. The card said "Starts 9 AM" until
    // nine, and nothing for the rest of the week.
    test.each([
      ['before 9 AM on the first day', new Date(2026, 6, 4, 8, 30, 0)],
      ['after 9 AM on the first day', new Date(2026, 6, 4, 10, 0, 0)],
      ['in the middle of it', new Date(2026, 6, 7, 10, 0, 0)],
    ])('a week to do it in says the last day of it: %s', (_name, now) => {
      const { startDate, endDate } = schedulePresetToDates('this_week', NOW);
      jest.setSystemTime(now);
      try {
        expect(getScheduleChip('scheduled', startDate, endDate)).toEqual({
          label: 'By Sat, Jul 11',
          icon: '📅',
          variant: 'normal',
        });
      } finally {
        jest.setSystemTime(NOW);
      }
    });

    test('starting tomorrow shows a tomorrow chip', () => {
      const chip = getScheduleChip('scheduled', iso(2026, 6, 5, 9, 0));
      expect(chip).toEqual({ label: 'Tomorrow', icon: '📅', variant: 'normal' });
    });

    test('starting later this week shows a dated chip', () => {
      const chip = getScheduleChip('scheduled', iso(2026, 6, 7, 9, 0));
      expect(chip).toEqual({ label: 'Tue, Jul 7', icon: '📅', variant: 'normal' });
    });

    test('starting beyond this week is muted', () => {
      const chip = getScheduleChip('scheduled', iso(2026, 6, 20, 9, 0));
      expect(chip).toEqual({ label: 'Mon, Jul 20', icon: '📅', variant: 'muted' });
    });
  });

  describe('scheduled — no dates', () => {
    test('uses duration as a fallback when present', () => {
      const chip = getScheduleChip('scheduled', null, null, 120);
      expect(chip).toEqual({ label: '~2 hrs', icon: '⌛', variant: 'muted' });
    });

    test('returns null when nothing else is known', () => {
      expect(getScheduleChip('scheduled')).toBeNull();
    });
  });
});

describe('formatScheduleDescription', () => {
  test('describes ASAP schedules', () => {
    expect(formatScheduleDescription({ type: 'asap' })).toBe('Needed ASAP');
  });

  test('describes flexible schedules', () => {
    expect(formatScheduleDescription({ type: 'flexible' })).toBe('Flexible schedule');
  });

  // "Pick a date" opens a calendar with no clock, and stores the moment of the
  // tap as the time. That moment used to be printed as the start time.
  describe('a date picked in the calendar says the day, never an hour', () => {
    const pickedAt = (d: number, h: number, mi: number, s = 30) => new Date(2026, 6, d, h, mi, s, 412).toISOString();

    test.each([
      ['today', pickedAt(4, 15, 47), 'Today'],
      ['tomorrow', pickedAt(5, 15, 47), 'Tomorrow'],
      ['a later date', pickedAt(10, 15, 47), 'Fri, Jul 10'],
      ['a date that has passed', pickedAt(1, 15, 47), 'Wed, Jul 1'],
      // Android's picker drops the seconds, so a round time proves nothing.
      ['a tap on the hour', iso(2026, 6, 10, 14, 0), 'Fri, Jul 10'],
    ])('%s', (_name, startDate, expected) => {
      expect(formatScheduleDescription({ type: 'scheduled', startDate })).toBe(expected);
    });
  });

  // What the chips and the When step store, written out by schedulePresetToDates.
  describe('a day choice says the days, never 9 AM or 11:59 PM', () => {
    test.each([
      ['today', 'Today'],
      ['tomorrow', 'Tomorrow'],
      // NOW is a Saturday.
      ['this_weekend', 'Today to tomorrow'],
      ['this_week', 'Today to Sat, Jul 11'],
    ] as const)('%s', (preset, expected) => {
      expect(formatScheduleDescription({ type: 'scheduled', ...schedulePresetToDates(preset) })).toBe(expected);
    });

    test('a weekend still ahead names both days', () => {
      const wednesday = new Date(2026, 6, 8, 16, 20, 0);
      expect(formatScheduleDescription({ type: 'scheduled', ...schedulePresetToDates('this_weekend', wednesday) })).toBe(
        'Sat, Jul 11 to Sun, Jul 12'
      );
    });

    test('a window that began before today keeps both ends', () => {
      const monday = new Date(2026, 5, 29, 12, 0, 0);
      expect(formatScheduleDescription({ type: 'scheduled', ...schedulePresetToDates('this_week', monday) })).toBe(
        'Mon, Jun 29 to Mon, Jul 6'
      );
    });

    test('reads the same on a phone in another time zone', () => {
      // "Tomorrow", chosen in a zone three hours ahead of this phone.
      const threeHoursEast = (isoDate: string) => new Date(new Date(isoDate).getTime() - 3 * 60 * 60 * 1000).toISOString();
      const { startDate, endDate } = schedulePresetToDates('tomorrow');
      expect(
        formatScheduleDescription({ type: 'scheduled', startDate: threeHoursEast(startDate), endDate: threeHoursEast(endDate) })
      ).toBe('Tomorrow');
    });

    test('a clock change inside the window does not turn it back into times', () => {
      const { startDate, endDate } = schedulePresetToDates('this_week');
      for (const hour of [-1, 1]) {
        const shifted = new Date(new Date(endDate).getTime() + hour * 60 * 60 * 1000).toISOString();
        expect(formatScheduleDescription({ type: 'scheduled', startDate, endDate: shifted })).toBe('Today to Sat, Jul 11');
      }
    });
  });

  test('names the day a window with real times ends on, when it is another day', () => {
    expect(
      formatScheduleDescription({ type: 'scheduled', startDate: iso(2026, 6, 10, 10, 0), endDate: iso(2026, 6, 12, 14, 0) })
    ).toBe('Starts Fri, Jul 10, 10 AM · until Sun, Jul 12, 2 PM');
  });

  test('a window with real times that has begun no longer "starts"', () => {
    expect(
      formatScheduleDescription({ type: 'scheduled', startDate: iso(2026, 6, 2, 10, 0), endDate: iso(2026, 6, 2, 12, 0) })
    ).toBe('Thu, Jul 2, 10 AM · until 12 PM');
  });

  test('describes an end-only deadline today', () => {
    const schedule: BountySchedule = { type: 'scheduled', endDate: iso(2026, 6, 4, 18, 0) };
    expect(formatScheduleDescription(schedule)).toBe('Due today by 6 PM');
  });

  test('describes an end-only deadline on a future date', () => {
    const schedule: BountySchedule = { type: 'scheduled', endDate: iso(2026, 6, 6, 17, 0) };
    expect(formatScheduleDescription(schedule)).toBe('Due by Mon, Jul 6, 5 PM');
  });

  test('joins a start and end window', () => {
    const schedule: BountySchedule = {
      type: 'scheduled',
      startDate: iso(2026, 6, 4, 14, 0),
      endDate: iso(2026, 6, 4, 18, 0),
    };
    expect(formatScheduleDescription(schedule)).toBe('Today at 2 PM · until 6 PM');
  });

  test('appends conditional end, arrival and duration notes', () => {
    const schedule: BountySchedule = {
      type: 'scheduled',
      startDate: iso(2026, 6, 4, 14, 0),
      endDate: iso(2026, 6, 4, 18, 0),
      conditionalEndNote: 'until the first Associate arrives',
      latestArrivalTime: iso(2026, 6, 4, 15, 0),
      durationMinutes: 120,
    };
    expect(formatScheduleDescription(schedule)).toBe(
      'Today at 2 PM · until 6 PM · or until the first Associate arrives · Arrive by 3 PM · ~2 hrs'
    );
  });

  test('falls back gracefully when a scheduled entry has no details', () => {
    expect(formatScheduleDescription({ type: 'scheduled' })).toBe('No schedule set');
  });
});

describe('schedulePresetToDates', () => {
  test('today spans 9 AM to end of day today', () => {
    const { startDate, endDate } = schedulePresetToDates('today');
    const start = new Date(startDate);
    const end = new Date(endDate);

    expect(start.getFullYear()).toBe(2026);
    expect(start.getMonth()).toBe(6);
    expect(start.getDate()).toBe(4);
    expect(start.getHours()).toBe(9);
    expect(start.getMinutes()).toBe(0);

    expect(end.getDate()).toBe(4);
    expect(end.getHours()).toBe(23);
    expect(end.getMinutes()).toBe(59);
  });

  test('tomorrow spans 9 AM to end of the next day', () => {
    const { startDate, endDate } = schedulePresetToDates('tomorrow');
    const start = new Date(startDate);
    const end = new Date(endDate);

    expect(start.getDate()).toBe(5);
    expect(start.getHours()).toBe(9);
    expect(end.getDate()).toBe(5);
    expect(end.getHours()).toBe(23);
  });

  test('this_week starts today at 9 AM and ends seven days out', () => {
    const { startDate, endDate } = schedulePresetToDates('this_week');
    const start = new Date(startDate);
    const end = new Date(endDate);

    expect(start.getDate()).toBe(4);
    expect(start.getHours()).toBe(9);
    expect(end.getDate()).toBe(11);
    expect(end.getHours()).toBe(23);
  });
});
