/**
 * Step 1's hint and blocked-tap wording (app/screens/CreateBounty/quick/stepTaskCopy.ts).
 *
 * The 10-character floor itself is pinned here too (20 until 2026-12-17).
 * The server's in-person rule (20261019230000_posting_quality_rules, behind
 * require_in_person_description, off in production) still asks for 20; see
 * __tests__/unit/posting-quality-rules-migration.test.ts. The one exception
 * on the client, an edited template example, is in
 * __tests__/unit/screens/task-details.test.ts.
 */
import {
  MIN_DETAIL_LENGTH,
  stepTaskBlockedNotice,
  stepTaskHint,
} from '../../app/screens/CreateBounty/quick/stepTaskCopy';
import { validateDescription } from '../../lib/utils/bounty-validation';

const TITLE = 'Walk my dog';
const hint = (detail: string, missingField: Parameters<typeof stepTaskHint>[0]['missingField'] = null, title = TITLE) =>
  stepTaskHint({ title, detail, missingField });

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

describe('stepTaskHint by details length', () => {
  it('0 characters: asks for what and when', () => {
    expect(hint('', 'description')).toBe('Add what and when to continue');
    // Whitespace alone is still nothing.
    expect(hint('   ', 'description')).toBe('Add what and when to continue');
  });

  it.each([
    [1, '9 more letters'],
    [8, '2 more letters'],
    [9, '1 more letter'],
  ])('%i characters: counts down in letters (%s)', (length, expected) => {
    expect(hint('x'.repeat(length), 'description')).toBe(expected);
  });

  it('counts trimmed, like the validator', () => {
    expect(hint(`  ${'x'.repeat(9)}  `, 'description')).toBe('1 more letter');
  });

  it.each([10, 11, 200])('%i characters: says what comes next', (length) => {
    expect(hint('x'.repeat(length))).toBe('Location and reward come next');
  });

  it('10+ characters but no usable title: points back at the title', () => {
    expect(hint('x'.repeat(25), 'title', '')).toBe('Name the job to continue');
  });

  it('10+ characters with contact details: says to remove them', () => {
    expect(hint('x'.repeat(25), 'contact')).toBe('Remove contact details to continue');
  });

  it('becomes a counter on long titles', () => {
    expect(hint('', 'description', 'x'.repeat(95))).toBe('95/120');
  });
});

describe('stepTaskBlockedNotice', () => {
  const notice = (title: string, detail: string, missingField: Parameters<typeof stepTaskBlockedNotice>[0]['missingField']) =>
    stepTaskBlockedNotice({ title, detail, missingField });

  it('names the details field and what is left', () => {
    expect(notice(TITLE, 'Saturday', 'description')).toBe(
      'Add a few words about what and when — 2 more letters'
    );
    expect(notice(TITLE, '', 'description')).toBe(
      'Add a few words about what and when — 10 more letters'
    );
    expect(notice(TITLE, 'x'.repeat(9), 'description')).toBe(
      'Add a few words about what and when — 1 more letter'
    );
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
