/**
 * The words for chat across several jobs with one person pass the plain
 * language rule (job, helper, offer; never hunter, bounty, applicant...).
 */
import { JARGON } from '../../helpers/jargon';
import { JOB_CHAT_COPY } from '../../../lib/utils/job-chat-copy';

function everyString(): string[] {
  const out: string[] = [];
  for (const value of Object.values(JOB_CHAT_COPY)) {
    if (typeof value === 'string') out.push(value);
    else if (typeof value === 'function') {
      const fn = value as (...args: unknown[]) => string;
      out.push(fn('Rake leaves', 1), fn('Lee', 1), fn('Lee', 3));
    }
  }
  return out;
}

it('uses no jargon in any state', () => {
  const strings = everyString();
  expect(strings.length).toBeGreaterThan(10);
  for (const s of strings) expect(s).not.toMatch(JARGON);
});

it('says which job, in plain words', () => {
  expect(JOB_CHAT_COPY.about('Rake leaves')).toBe('About: Rake leaves');
  expect(JOB_CHAT_COPY.whichJob).toBe('Which job is this about?');
  expect(JOB_CHAT_COPY.otherJobsWith('Lee', 1)).toBe('Your other job with Lee');
  expect(JOB_CHAT_COPY.otherJobsWith('Lee', 2)).toBe('Your other jobs with Lee');
});
