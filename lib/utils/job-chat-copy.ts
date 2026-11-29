/**
 * Words for chat that spans more than one job with the same person: the
 * combined Chat view's "About:" labels, chip and "Which job?" question, and
 * the job thread's link to their other jobs. Covered by the jargon test
 * (__tests__/unit/utils/job-chat-copy.test.ts).
 */

export const JOB_CHAT_COPY = {
  /** Label above messages about one job, and the chip above the message box. */
  about: (jobTitle: string) => `About: ${jobTitle}`,
  /** Label above messages that aren't in any job's conversation. */
  aboutNoJob: 'Other messages',
  /** The chip's action. */
  change: 'Change',
  /** The chip while no job is chosen yet (two or more jobs going). */
  chooseJob: 'Choose which job this is about',
  /** The question on the first send when two or more jobs are going. */
  whichJob: 'Which job is this about?',
  whichJobHint: 'Your message will go to that job’s conversation.',
  notNow: 'Not now',
  /** The job thread's link to the other jobs they share. */
  otherJobsWith: (name: string, count: number) =>
    count === 1 ? `Your other job with ${name}` : `Your other jobs with ${name}`,
  openOtherJob: (jobTitle: string) => `Open the conversation about ${jobTitle}`,
  /** A job whose title couldn't be read. */
  untitledJob: 'Untitled job',
  /** Read aloud on a label. */
  aboutA11y: (jobTitle: string) => `Messages about ${jobTitle}`,
} as const;
