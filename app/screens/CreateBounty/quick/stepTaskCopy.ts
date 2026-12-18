import type { MissingField } from '../composerTelemetry';

// Mirrors lib/utils/bounty-validation.ts validateDescription: 10 since
// 2026-12-17 (was 20). Step 1 no longer uses it (it counts words across the
// title and details instead; quick/taskDetails.ts). It is still the floor
// for editing the details of a live bounty. The server rule for in-person
// bounties (20261019230000_posting_quality_rules, behind
// posting_policy_config.require_in_person_description, off in production)
// still asks for 20 and must stay off while step 1 allows empty details.
export const MIN_DETAIL_LENGTH = 10;

// Mirrors validateTitle's minimum.
export const MIN_TITLE_LENGTH = 5;

// validateTitle caps titles at 120 characters.
export const MAX_TITLE_LENGTH = 120;

// Past this many title characters the hint becomes a character counter.
const TITLE_COUNTER_FROM = 90;

export interface StepTaskCopyInput {
  /** draft.title, untrimmed (the counter shows what the field holds). */
  title: string;
  /** draft.description, untrimmed. */
  detail: string;
  /** The first thing still stopping Next, or null when Next is enabled. */
  missingField: MissingField | null;
  /** The details are still exactly a template's example. Default false. */
  uneditedExample?: boolean;
  /** Words step 1 still needs across title and details (quick/taskDetails.ts wordsMissing). Default 0. */
  wordsMissing?: number;
}

const plural = (n: number, word: string) => `${n} more ${word}${n === 1 ? '' : 's'}`;

/**
 * The line beside Next: what is left to do, in the order a poster fills the
 * card. Plain words ("letters"), because the people stuck here were not
 * counting characters.
 */
export function stepTaskHint({
  title,
  detail,
  missingField,
  uneditedExample = false,
  wordsMissing = 0,
}: StepTaskCopyInput): string {
  if (title.length > TITLE_COUNTER_FROM) return `${title.length}/${MAX_TITLE_LENGTH}`;
  if (uneditedExample) return 'Change the example to continue';
  if (wordsMissing > 0) {
    if (!title.trim() && !detail.trim()) return 'Say what you need done to continue';
    return plural(wordsMissing, 'word');
  }
  if (missingField === 'title') return 'Name the job to continue';
  if (missingField === 'contact') return 'Remove contact details to continue';
  // Details are optional, but posts with them get chosen: ask, don't block.
  if (!detail.trim()) return 'Add when and details to get more replies';
  return 'Location and reward come next';
}

/**
 * What a tap on the disabled Next says, naming the field it just moved the
 * poster to and how much is left.
 */
export function stepTaskBlockedNotice({
  title,
  detail,
  missingField,
  uneditedExample = false,
  wordsMissing = 0,
}: StepTaskCopyInput): string | null {
  switch (missingField) {
    case 'title': {
      const length = title.trim().length;
      if (length === 0) return 'Say what you need done first, like “walk my dog”';
      return `Name the job in a few words — ${plural(MIN_TITLE_LENGTH - length, 'letter')}`;
    }
    case 'description':
      if (uneditedExample) return 'Change the example to what you need, and when';
      if (wordsMissing <= 0) return 'Add a few words about what you need';
      return `Add a few words about what you need — ${plural(wordsMissing, 'word')}`;
    case 'contact':
      return 'Take out the phone number, email or link to continue';
    default:
      return null;
  }
}
