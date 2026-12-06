/**
 * The "When do you need it?" chips under step 1's details field.
 *
 * A returning poster typed "Take trash to dump" (18 letters) and never got
 * Next to turn on: the details need 20 (MIN_DETAIL_LENGTH). The chips let a
 * short request reach it with a real answer to "when?", written as a
 * sentence the poster can still edit. Nothing here pads text to reach 20:
 * every word written is the title the poster typed or the time they chose.
 *
 * Pure, so the sentence rules can be tested without the screen.
 */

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
  // Only focuses the details field, for a poster who wants to type the time.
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
