/**
 * Step 1's hint and blocked-tap wording (app/screens/CreateBounty/quick/stepTaskCopy.ts).
 *
 * Step 1 counts words across title and details (3 needed; the rule itself is
 * in __tests__/unit/screens/task-details.test.ts). The 10-character
 * MIN_DETAIL_LENGTH pinned here is the floor for editing a live bounty's
 * details. The server's in-person rule (behind
 * require_in_person_description, off in production) still asks for 20; see
 * __tests__/unit/posting-quality-rules-migration.test.ts.
 */
import {
  MIN_DETAIL_LENGTH,
  stepTaskBlockedNotice,
  stepTaskHint,
} from '../../app/screens/CreateBounty/quick/stepTaskCopy';
import { validateDescription } from '../../lib/utils/bounty-validation';

const TITLE = 'Walk my dog';
const hint = (
  detail: string,
  missingField: Parameters<typeof stepTaskHint>[0]['missingField'] = null,
  title = TITLE,
  wordsMissing = 0
) => stepTaskHint({ title, detail, missingField, wordsMissing });

describe('MIN_DETAIL_LENGTH', () => {
  it('matches the shared description validator', () => {
    expect(MIN_DETAIL_LENGTH).toBe(10);
    expect(validateDescription('x'.repeat(9))).not.toBeNull();
    expect(validateDescription('x'.repeat(10))).toBeNull();
  });

  it('lets through the 18 letters that stopped a poster on 2026-12-16', () => {
    expect(validateDescription('Take trash to dump')).toBeNull();
  });
});

describe('stepTaskHint', () => {
  it('nothing written yet: asks for the job', () => {
    expect(hint('', 'description', '', 3)).toBe('Say what you need done to continue');
    expect(hint('   ', 'description', '  ', 3)).toBe('Say what you need done to continue');
  });

  it.each([
    [2, '2 more words'],
    [1, '1 more word'],
  ])('%i words short: counts down in words (%s)', (missing, expected) => {
    expect(hint('', 'description', 'Help', missing)).toBe(expected);
  });

  it('enough words but no details: asks for them without blocking', () => {
    expect(hint('')).toBe('Add when and details to get more replies');
  });

  it.each(['Saturday 9am', 'x'.repeat(200)])('enough words and details: says what comes next', (detail) => {
    expect(hint(detail)).toBe('Location and reward come next');
  });

  it('enough words but no usable title: points back at the title', () => {
    expect(hint('Take three bags to the curb', 'title', '')).toBe('Name the job to continue');
  });

  it('enough words with contact details: says to remove them', () => {
    expect(hint('x'.repeat(25), 'contact')).toBe('Remove contact details to continue');
  });

  it('becomes a counter on long titles', () => {
    expect(hint('', 'description', 'x'.repeat(95))).toBe('95/120');
  });
});

describe('stepTaskBlockedNotice', () => {
  const notice = (
    title: string,
    detail: string,
    missingField: Parameters<typeof stepTaskBlockedNotice>[0]['missingField'],
    wordsMissing = 0
  ) => stepTaskBlockedNotice({ title, detail, missingField, wordsMissing });

  it('names the details field and the words still needed', () => {
    expect(notice('Help', '', 'description', 2)).toBe('Add a few words about what you need — 2 more words');
    expect(notice('', '', 'description', 3)).toBe('Add a few words about what you need — 3 more words');
    expect(notice('Trash', 'two', 'description', 1)).toBe('Add a few words about what you need — 1 more word');
  });

  it('asks for the job first when the title is empty', () => {
    expect(notice('', '', 'title')).toBe('Say what you need done first, like “walk my dog”');
  });

  it('counts a too-short title up to its 5-letter minimum', () => {
    expect(notice('abc', 'x'.repeat(20), 'title')).toBe('Name the job in a few words — 2 more letters');
  });

  it('says to take out contact details', () => {
    expect(notice(TITLE, 'call 410-555-1212', 'contact')).toBe(
      'Take out the phone number, email or link to continue'
    );
  });

  it('says nothing once Next is enabled', () => {
    expect(notice(TITLE, 'x'.repeat(20), null)).toBeNull();
  });
});
