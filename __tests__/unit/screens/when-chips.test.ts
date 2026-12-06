/**
 * "When do you need it?" chips (quick/whenChips.ts): the sentence a chip
 * writes into step 1's details, and that two chips never stack.
 *
 * Background: a returning poster typed "Take trash to dump" (18 letters),
 * couldn't get Next on (details need 20), and left.
 */
import {
  applyWhenChip,
  findWhenChip,
  selectedWhenChip,
  WHEN_CHIPS,
  type WhenChipId,
} from '../../../app/screens/CreateBounty/quick/whenChips';
import { validateTaskDetail } from '../../../app/screens/CreateBounty/quick/taskDetails';

const chip = (id: WhenChipId) => findWhenChip(id)!;

describe('applyWhenChip', () => {
  it('turns a short typed title plus "Tomorrow" into details that pass the 20-letter gate', () => {
    const title = 'Take trash to dump';
    expect(validateTaskDetail({ title, description: '' })).not.toBeNull();
    const description = applyWhenChip(chip('tomorrow'), { title, detail: '' });
    expect(description).toBe('Take trash to dump, tomorrow.');
    expect(validateTaskDetail({ title, description: description ?? undefined })).toBeNull();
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

  it('never pads short details to 20: a 3-letter answer plus a time still fails', () => {
    const description = applyWhenChip(chip('today'), { title: 'Take trash to dump', detail: 'abc' });
    expect(description).toBe('abc, today.');
    expect(validateTaskDetail({ title: 'Take trash to dump', description: description ?? undefined })).not.toBeNull();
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
