/**
 * The "When do you need it?" chips under step 1's details field.
 *
 * A returning poster typed "Take trash to dump" (18 letters) and never got
 * Next to turn on: the details then needed 20 letters. The chips give a short
 * request a real answer to "when?", written as a sentence the poster can
 * still edit. Since 2026-12-17 step 1 asks for 3 of the poster's own words
 * across the title and details (taskDetails.ts), and a chip's words never
 * count toward them: every word written here is the title the poster typed
 * or the time they chose, so nothing pads a post past the bar.
 *
 * Pure, so the sentence rules can be tested without the screen.
 */

import { schedulePresetToDates } from '../../../../lib/utils/schedule-utils';

export type WhenChipId = 'today' | 'tomorrow' | 'this_weekend' | 'this_week' | 'say_time';

export interface WhenChip {
  id: WhenChipId;
  label: string;
  /** Written into the details, lower case. null: the chip writes nothing. */
  phrase: string | null;
}

export const WHEN_CHIPS: readonly WhenChip[] = [
  { id: 'today', label: 'Today', phrase: 'today' },
  { id: 'tomorrow', label: 'Tomorrow', phrase: 'tomorrow' },
  { id: 'this_weekend', label: 'This weekend', phrase: 'this weekend' },
  { id: 'this_week', label: 'Any day this week', phrase: 'any day this week' },
  // Writes nothing: takes back an earlier chip's time and focuses the details,
  // for a poster who wants to type the time.
  { id: 'say_time', label: "I'll say a time", phrase: null },
];

export function findWhenChip(id: string | null | undefined): WhenChip | undefined {
  return WHEN_CHIPS.find((chip) => chip.id === id);
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

// After a title or a clause: "Take trash to dump, tomorrow."
const clauseForm = (phrase: string) => `, ${phrase}.`;
// After a finished sentence, or on its own: "Two bags. Tomorrow."
const sentenceForm = (phrase: string) => `${capitalize(phrase)}.`;

interface Located {
  start: number;
  end: number;
  form: 'clause' | 'sentence';
}

/**
 * Where an earlier chip's phrase still sits in the details, as that chip
 * wrote it. The last occurrence wins, so text the poster typed after it is
 * kept. null once the poster has edited the phrase itself: it is theirs now.
 */
function locatePhrase(detail: string, phrase: string): Located | null {
  const clause = clauseForm(phrase);
  const clauseAt = detail.lastIndexOf(clause);
  const sentence = sentenceForm(phrase);
  let sentenceAt = detail.lastIndexOf(sentence);
  // A sentence starts the text or follows a space ("Two bags. Tomorrow.").
  while (sentenceAt > 0 && !/\s/.test(detail[sentenceAt - 1])) {
    sentenceAt = detail.lastIndexOf(sentence, sentenceAt - 1);
  }
  if (clauseAt < 0 && sentenceAt < 0) return null;
  if (clauseAt >= sentenceAt) return { start: clauseAt, end: clauseAt + clause.length, form: 'clause' };
  return { start: sentenceAt, end: sentenceAt + sentence.length, form: 'sentence' };
}

/** The chip whose phrase is still in the details as written, for the selected style. */
export function selectedWhenChip(
  detail: string | null | undefined,
  whenChipId: string | null | undefined
): WhenChipId | null {
  const chip = findWhenChip(whenChipId);
  if (!chip?.phrase) return null;
  return locatePhrase(detail || '', chip.phrase) ? chip.id : null;
}

export interface WhenChipInput {
  title: string;
  detail: string;
  /** draft.whenChipId: the chip that last wrote into the details. */
  previousChipId?: string | null;
  /** The details are still exactly a template's example, not the poster's words. */
  detailIsExample?: boolean;
}

/**
 * The details after a chip tap, or null when the chip writes nothing
 * ("I'll say a time").
 *
 * - Details empty (or still a template's example): "<title>, <phrase>.",
 *   e.g. "Take trash to dump, tomorrow." With no title yet, "<Phrase>."
 * - Details already written: the phrase is added once at the end, as
 *   " <Phrase>." after a finished sentence or ", <phrase>." after a clause.
 * - The earlier chip's phrase, if still there as written, is swapped for
 *   the new one in place: two chips never stack.
 */
export function applyWhenChip(chip: WhenChip, input: WhenChipInput): string | null {
  if (!chip.phrase) return null;
  const detail = input.detailIsExample ? '' : input.detail;

  const previous = findWhenChip(input.previousChipId);
  const located = previous?.phrase ? locatePhrase(detail, previous.phrase) : null;
  if (located) {
    const replacement = located.form === 'clause' ? clauseForm(chip.phrase) : sentenceForm(chip.phrase);
    return detail.slice(0, located.start) + replacement + detail.slice(located.end);
  }

  const base = detail.trimEnd();
  if (!base.trim()) {
    const title = input.title.trim().replace(/[\s.,;:!?]+$/, '');
    return title ? `${title}${clauseForm(chip.phrase)}` : sentenceForm(chip.phrase);
  }
  if (/[.!?]$/.test(base)) return `${base} ${sentenceForm(chip.phrase)}`;
  return `${base.replace(/[\s,;:]+$/, '')}${clauseForm(chip.phrase)}`;
}

/**
 * The details a time chip writes from the title alone, into empty details:
 * "Take trash out, today.", or "Today." with no title yet. null for a chip
 * that writes nothing, or no chip.
 */
export function chipWrittenDetail(chipId: string | null | undefined, title: string): string | null {
  const chip = findWhenChip(chipId);
  if (!chip?.phrase) return null;
  return applyWhenChip(chip, { title, detail: '' });
}

/**
 * The details to write when the title changes, or null to leave them alone.
 *
 * A poster who taps a time chip before writing a title gets details that are
 * only "Today." (2026-12-16: one typed her job into the title box after
 * "Any day this week" and never touched the details). While the details are
 * still exactly what the chip wrote from the old title, they follow the new
 * one: "Today." becomes "Take trash out, today." as the title is typed. Once
 * the poster edits the details, they are theirs and stay as written.
 */
export function detailFollowingTitle(input: {
  chipId: string | null | undefined;
  detail: string;
  previousTitle: string;
  nextTitle: string;
}): string | null {
  const before = chipWrittenDetail(input.chipId, input.previousTitle);
  if (before === null || input.detail !== before) return null;
  const after = chipWrittenDetail(input.chipId, input.nextTitle);
  return after !== null && after !== input.detail ? after : null;
}

/**
 * The details with a chip's words taken back out, for "Remove" and for
 * "I'll say a time" (the poster is about to type a different one). Details the
 * chip wrote by itself become empty; anything the poster wrote is kept. Text
 * without the chip's phrase comes back unchanged.
 */
export function removeWhenChip(input: { chipId: string | null | undefined; title: string; detail: string }): string {
  const { chipId, title, detail } = input;
  const chip = findWhenChip(chipId);
  if (!chip?.phrase) return detail;
  if (detail === chipWrittenDetail(chip.id, title)) return '';
  const located = locatePhrase(detail, chip.phrase);
  if (!located) return detail;
  const before = detail.slice(0, located.start).trimEnd();
  const after = detail.slice(located.end).trimStart();
  if (!after) return before;
  if (!before) return after;
  // The clause form carried the sentence's full stop with it.
  return `${before}${/[.!?]$/.test(before) ? '' : '.'} ${after}`;
}

/**
 * The timing a chip set, in words the poster can check: "Sat, Dec 26 – Sun,
 * Dec 27". Read from the same schedule publishScheduleFromChip sends, so the
 * line can't promise a date the bounty won't carry. null when nothing is set.
 */
export function describeWhenChip(chipId: string | null | undefined, now: Date = new Date()): string | null {
  const schedule = scheduleForWhenChip(chipId, now);
  if (!schedule) return null;
  if (!schedule.startDate) return 'Any day this week';
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
  const start = day(schedule.startDate);
  const end = schedule.endDate ? day(schedule.endDate) : start;
  return start === end ? start : `${start} – ${end}`;
}

/** The structured timing a chip stands for, in the fields StepWhen writes. */
export interface WhenChipSchedule {
  scheduleType: 'scheduled' | 'flexible';
  startDate?: string;
  endDate?: string;
}

/**
 * What a chip means as a schedule: Today and Tomorrow are StepWhen's own
 * presets, This weekend the coming Saturday to Sunday, and Any day this week
 * flexible timing rather than an invented deadline. "I'll say a time" is
 * whatever the poster typed, so it maps to nothing.
 */
export function scheduleForWhenChip(id: string | null | undefined, now: Date = new Date()): WhenChipSchedule | null {
  switch (id) {
    case 'today':
    case 'tomorrow':
    case 'this_weekend':
      return { scheduleType: 'scheduled', ...schedulePresetToDates(id, now) };
    case 'this_week':
      return { scheduleType: 'flexible' };
    default:
      return null;
  }
}

/**
 * The timing to publish with, from the step-1 chip. A chip only ever wrote
 * words into the details, so a poster who tapped "This weekend" was published
 * with no schedule: the feed tagged the bounty "Limited details", ranked it
 * lower, and the screen after Post Bounty said it couldn't see when the job
 * needs doing (golden-path experience audit 2026-12-11).
 *
 * Empty when the poster set a schedule another way, or has since edited the
 * chip's words out of the details (the chip no longer speaks for them).
 */
export function publishScheduleFromChip(
  draft: { description?: string | null; whenChipId?: string | null; scheduleType?: string | null },
  now: Date = new Date()
): Partial<WhenChipSchedule> {
  if (draft.scheduleType) return {};
  const chip = selectedWhenChip(draft.description, draft.whenChipId);
  return scheduleForWhenChip(chip, now) ?? {};
}
