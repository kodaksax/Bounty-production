/**
 * "When do you need it?" chips (quick/whenChips.ts): the sentence a chip
 * writes into step 1's details, and that two chips never stack.
 *
 * Background: a returning poster typed "Take trash to dump" (18 letters),
 * couldn't get Next on (details need 20), and left.
 */
import {
  applyWhenChip,
  describeWhenChip,
  detailFollowingTitle,
  findWhenChip,
  publishScheduleFromChip,
  removeWhenChip,
  scheduleForWhenChip,
  selectedWhenChip,
  WHEN_CHIPS,
  type WhenChipId,
} from '../../../app/screens/CreateBounty/quick/whenChips';
import { validateTaskDetail } from '../../../app/screens/CreateBounty/quick/taskDetails';
import { getDraftCompleteness } from '../../../lib/utils/bounty-completeness';
import { isBountyDeadlinePassed, schedulePresetToDates } from '../../../lib/utils/schedule-utils';

const chip = (id: WhenChipId) => findWhenChip(id)!;

describe('applyWhenChip', () => {
  it('turns a typed title plus "Tomorrow" into a sentence; the time does not count toward the 3 words', () => {
    const title = 'Take trash to dump';
    expect(validateTaskDetail({ title, description: '' })).toBeNull();
    const description = applyWhenChip(chip('tomorrow'), { title, detail: '' });
    expect(description).toBe('Take trash to dump, tomorrow.');
    expect(validateTaskDetail({ title, description: description ?? undefined, whenChipId: 'tomorrow' })).toBeNull();
    // Two words of title plus a chip is still two words.
    const short = applyWhenChip(chip('tomorrow'), { title: 'Trash run', detail: '' });
    expect(validateTaskDetail({ title: 'Trash run', description: short ?? undefined, whenChipId: 'tomorrow' })).not.toBeNull();
  });

  it('with no title yet writes only the chosen time', () => {
    expect(applyWhenChip(chip('this_weekend'), { title: '  ', detail: '' })).toBe('This weekend.');
  });

  it('drops trailing punctuation from the title before the time', () => {
    expect(applyWhenChip(chip('today'), { title: 'Mow the lawn. ', detail: '' })).toBe('Mow the lawn, today.');
  });

  it('adds the time once to details already written', () => {
    expect(applyWhenChip(chip('tomorrow'), { title: 'Trash', detail: 'Two bags by the door.' })).toBe(
      'Two bags by the door. Tomorrow.'
    );
    expect(applyWhenChip(chip('tomorrow'), { title: 'Trash', detail: 'Two bags by the door ' })).toBe(
      'Two bags by the door, tomorrow.'
    );
  });

  it('a second chip replaces the first phrase instead of stacking', () => {
    const title = 'Take trash to dump';
    const first = applyWhenChip(chip('tomorrow'), { title, detail: '' })!;
    const second = applyWhenChip(chip('today'), { title, detail: first, previousChipId: 'tomorrow' });
    expect(second).toBe('Take trash to dump, today.');

    const appended = applyWhenChip(chip('today'), { title, detail: 'Two bags.' })!;
    expect(applyWhenChip(chip('this_week'), { title, detail: appended, previousChipId: 'today' })).toBe(
      'Two bags. Any day this week.'
    );
  });

  it('swaps the phrase in place when the poster typed more after it', () => {
    const detail = 'Take trash to dump, tomorrow. Two bags by the door.';
    expect(applyWhenChip(chip('today'), { title: 'x', detail, previousChipId: 'tomorrow' })).toBe(
      'Take trash to dump, today. Two bags by the door.'
    );
  });

  it('never stacks the same chip tapped twice', () => {
    const detail = 'Take trash to dump, tomorrow.';
    expect(applyWhenChip(chip('tomorrow'), { title: 'x', detail, previousChipId: 'tomorrow' })).toBe(detail);
  });

  it('appends once the poster has rewritten the earlier phrase (it is theirs now)', () => {
    const detail = 'Take trash to dump, tomorrow morning please';
    expect(applyWhenChip(chip('today'), { title: 'x', detail, previousChipId: 'tomorrow' })).toBe(
      'Take trash to dump, tomorrow morning please, today.'
    );
  });

  it("writes over a template's untouched example rather than after it", () => {
    expect(
      applyWhenChip(chip('today'), {
        title: 'Walk my dog',
        detail: 'One 30-minute walk for a friendly lab, Saturday morning',
        detailIsExample: true,
      })
    ).toBe('Walk my dog, today.');
  });

  it('"I\'ll say a time" writes nothing', () => {
    expect(applyWhenChip(chip('say_time'), { title: 'Trash', detail: 'abc' })).toBeNull();
  });

  it('"Any day this week" with no title yet writes 18 letters, enough for step 1 (2026-12-16 report)', () => {
    const description = applyWhenChip(chip('this_week'), { title: '', detail: '' });
    expect(description).toBe('Any day this week.');
    expect(description?.length).toBe(18);
    expect(validateTaskDetail({ title: 'Take my trash to the curb', description: description ?? undefined })).toBeNull();
  });

  it.each([
    ['today', 'Today.', 'Take trash out, today.'],
    ['tomorrow', 'Tomorrow.', 'Take trash out, tomorrow.'],
  ] as const)('%s tapped before the title: the details follow the title as it is typed', (id, bare, full) => {
    expect(applyWhenChip(chip(id), { title: '', detail: '' })).toBe(bare);
    const first = detailFollowingTitle({ chipId: id, detail: bare, previousTitle: '', nextTitle: 'T' });
    expect(first).toBe(`T, ${id}.`);
    expect(
      detailFollowingTitle({ chipId: id, detail: first!, previousTitle: 'T', nextTitle: 'Take trash out' })
    ).toBe(full);
    expect(validateTaskDetail({ title: 'Take trash out', description: full })).toBeNull();
  });

  it('leaves details alone once the poster has edited them, or with no chip', () => {
    expect(
      detailFollowingTitle({ chipId: 'today', detail: 'Today. Two bags', previousTitle: '', nextTitle: 'Trash' })
    ).toBeNull();
    expect(detailFollowingTitle({ chipId: undefined, detail: 'Today.', previousTitle: '', nextTitle: 'Trash' })).toBeNull();
    expect(detailFollowingTitle({ chipId: 'say_time', detail: '', previousTitle: '', nextTitle: 'Trash' })).toBeNull();
  });

  it('an emptied title takes the details back to the bare time', () => {
    expect(
      detailFollowingTitle({ chipId: 'today', detail: 'Trash, today.', previousTitle: 'Trash', nextTitle: '' })
    ).toBe('Today.');
  });

  it("never pads short details: a chip's words don't make up the 3", () => {
    const description = applyWhenChip(chip('today'), { title: 'Trash', detail: 'a' });
    expect(description).toBe('a, today.');
    expect(validateTaskDetail({ title: 'Trash', description: description ?? undefined, whenChipId: 'today' })).not.toBeNull();
  });
});

describe('selectedWhenChip', () => {
  it('is the chip whose phrase is still there as written', () => {
    expect(selectedWhenChip('Take trash to dump, tomorrow.', 'tomorrow')).toBe('tomorrow');
    expect(selectedWhenChip('Take trash to dump, tomorrow morning', 'tomorrow')).toBeNull();
    expect(selectedWhenChip('Take trash to dump, tomorrow.', null)).toBeNull();
    expect(selectedWhenChip('Anything', 'say_time')).toBeNull();
  });
});

describe('WHEN_CHIPS', () => {
  it('offers the five choices in order', () => {
    expect(WHEN_CHIPS.map((c) => c.label)).toEqual([
      'Today',
      'Tomorrow',
      'This weekend',
      'Any day this week',
      "I'll say a time",
    ]);
  });
});

// Golden-path experience audit 2026-12-11: a poster who tapped "This weekend"
// was published with no schedule, tagged "Limited details" in the feed, and
// told so on the screen after Post Bounty.
describe('scheduleForWhenChip', () => {
  // Local times: Wednesday 16 December 2026, 3 pm.
  const wednesday = new Date(2026, 11, 16, 15, 0, 0);
  const local = (iso: string | undefined) => {
    const d = new Date(iso!);
    return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()];
  };

  it('Today and Tomorrow are the same day windows StepWhen writes', () => {
    const today = scheduleForWhenChip('today', wednesday)!;
    expect(today.scheduleType).toBe('scheduled');
    expect(local(today.startDate)).toEqual([2026, 12, 16, 9, 0]);
    expect(local(today.endDate)).toEqual([2026, 12, 16, 23, 59]);
    const tomorrow = scheduleForWhenChip('tomorrow', wednesday)!;
    expect(local(tomorrow.startDate)).toEqual([2026, 12, 17, 9, 0]);
    expect(local(tomorrow.endDate)).toEqual([2026, 12, 17, 23, 59]);
  });

  // Review decision (PR #1127, F5): a tapped Today/Tomorrow chip publishes
  // exactly what StepWhen's Today/Tomorrow write, deadline included. So a
  // chip post leaves the feed when its day ends, like a StepWhen post does.
  // That's on purpose: the poster said when. The "has reached its end time"
  // notice wording is a separate, server-side fix that covers both paths.
  it('Today and Tomorrow equal StepWhen exactly (schedulePresetToDates), so both expire the same way', () => {
    for (const id of ['today', 'tomorrow'] as const) {
      expect(scheduleForWhenChip(id, wednesday)).toEqual({
        scheduleType: 'scheduled',
        ...schedulePresetToDates(id, wednesday),
      });
    }
    const today = scheduleForWhenChip('today', wednesday)!;
    const beforeMidnight = new Date(2026, 11, 16, 23, 0, 0).getTime();
    const afterMidnight = new Date(2026, 11, 17, 0, 1, 0).getTime();
    const passed = (now: number) => {
      const spy = jest.spyOn(Date, 'now').mockReturnValue(now);
      try {
        return isBountyDeadlinePassed({ status: 'open', end_date: today.endDate });
      } finally {
        spy.mockRestore();
      }
    };
    expect(passed(beforeMidnight)).toBe(false);
    expect(passed(afterMidnight)).toBe(true);
  });

  it('This weekend is the coming Saturday morning to Sunday night', () => {
    const weekend = scheduleForWhenChip('this_weekend', wednesday)!;
    expect(weekend.scheduleType).toBe('scheduled');
    expect(local(weekend.startDate)).toEqual([2026, 12, 19, 9, 0]);
    expect(local(weekend.endDate)).toEqual([2026, 12, 20, 23, 59]);
  });

  it('on a Saturday, this weekend starts today; on a Sunday it is just today', () => {
    const saturday = scheduleForWhenChip('this_weekend', new Date(2026, 11, 19, 10, 0, 0))!;
    expect(local(saturday.startDate)).toEqual([2026, 12, 19, 9, 0]);
    expect(local(saturday.endDate)).toEqual([2026, 12, 20, 23, 59]);
    const sunday = scheduleForWhenChip('this_weekend', new Date(2026, 11, 20, 10, 0, 0))!;
    expect(local(sunday.startDate)).toEqual([2026, 12, 20, 9, 0]);
    expect(local(sunday.endDate)).toEqual([2026, 12, 20, 23, 59]);
  });

  it('Any day this week is flexible, never an invented deadline', () => {
    expect(scheduleForWhenChip('this_week', wednesday)).toEqual({ scheduleType: 'flexible' });
  });

  it("I'll say a time, or no chip, is no schedule", () => {
    expect(scheduleForWhenChip('say_time', wednesday)).toBeNull();
    expect(scheduleForWhenChip(null, wednesday)).toBeNull();
  });
});

describe('publishScheduleFromChip', () => {
  const now = new Date(2026, 11, 16, 15, 0, 0);
  const detail = 'One couch from the living room to the curb. This weekend.';

  it('publishes the chip as a schedule, so the bounty is no longer missing its timing', () => {
    const draft = { title: 'Move my couch', description: detail, whenChipId: 'this_weekend', workType: 'online' as const };
    expect(getDraftCompleteness(draft).missing).toEqual(['timing']);
    const published = { ...draft, ...publishScheduleFromChip(draft, now) };
    expect(published.scheduleType).toBe('scheduled');
    expect(getDraftCompleteness(published).missing).toEqual([]);
  });

  it('leaves a schedule the poster set another way alone', () => {
    expect(publishScheduleFromChip({ description: detail, whenChipId: 'this_weekend', scheduleType: 'asap' }, now)).toEqual({});
  });

  it("adds nothing once the poster has edited the chip's words out", () => {
    const edited = 'One couch from the living room to the curb, Saturday after lunch.';
    expect(publishScheduleFromChip({ description: edited, whenChipId: 'this_weekend' }, now)).toEqual({});
  });
});

describe('removeWhenChip', () => {
  const title = 'Take trash to dump';
  it.each([
    ['details the chip wrote by itself', 'Take trash to dump, today.', ''],
    ['the time after a sentence', 'Two bags. Today.', 'Two bags.'],
    ['the time after a clause', 'Two bags, today.', 'Two bags'],
    ['the time before more words', 'Two bags, today. By the door', 'Two bags. By the door'],
    ['only the time', 'Today.', ''],
    ['details the poster rewrote', 'Today at noon', 'Today at noon'],
  ])('%s', (_name, detail, after) => {
    expect(removeWhenChip({ chipId: 'today', title, detail })).toBe(after);
  });
  it('leaves everything alone without a chip', () => {
    expect(removeWhenChip({ chipId: undefined, title, detail: 'Two bags, today.' })).toBe('Two bags, today.');
    expect(removeWhenChip({ chipId: 'say_time', title, detail: 'Two bags, today.' })).toBe('Two bags, today.');
  });
});

describe('describeWhenChip names the dates the bounty is published with', () => {
  const now = new Date('2026-12-23T12:00:00');
  it.each([
    ['today', 'Wed, Dec 23'],
    ['tomorrow', 'Thu, Dec 24'],
    ['this_weekend', 'Sat, Dec 26 – Sun, Dec 27'],
    ['this_week', 'Any day this week'],
    ['say_time', null],
    [undefined, null],
  ])('%s', (id, text) => expect(describeWhenChip(id, now)).toBe(text));
});
