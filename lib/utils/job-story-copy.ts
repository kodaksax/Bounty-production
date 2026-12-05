/**
 * "The story so far" on both job pages, in plain words.
 *
 * Source of truth: the server's event log for this job, read through
 * get_job_story (lib/services/job-story-service.ts), which returns only what
 * the viewer may see. The first message between the two people comes from the
 * job's thread (the log has no message events), as before.
 *
 * Fallback, only when that read fails: the job's own timestamps (posted,
 * chosen, first message), the rebuild the poster page used before.
 *
 * Money words follow the stage copy: money is "held by Bounty" / "paid into
 * Bounty" and "released"; an amount appears only where the server sent one.
 */
import { SHARED_THREAD_CARD as S } from './shared-job-copy';
import { firstName, formatJobAmount, formatJobDay } from '../my-jobs/format';
import type { JobStoryRow, JobStoryStatus } from '../services/job-story-service';

export type StorySide = 'poster' | 'helper';

export interface StoryLine {
  when: string;
  what: string;
}

export interface FirstTalk {
  at: string;
  mine: boolean;
}

/** Shown in place of a day the server only estimated. */
export const STORY_EARLIER = 'Earlier';

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function dayOf(at: string, now: Date): string {
  return capitalize(formatJobDay(at, now) ?? '');
}

interface Names {
  /** The other person, mid-sentence: "Sam" / "your helper" / "the poster". */
  other: string;
  /** The same at the start of a sentence. */
  Other: string;
  /** Possessive at the start of a sentence: "Lee's" / "The poster's". */
  OtherS: string;
}

function namesFor(side: StorySide, otherName: string | null | undefined): Names {
  const first = firstName(otherName);
  if (first) return { other: first, Other: first, OtherS: `${first}'s` };
  return side === 'poster'
    ? { other: 'your helper', Other: 'Your helper', OtherS: "Your helper's" }
    : { other: 'the poster', Other: 'The poster', OtherS: "The poster's" };
}

const money = (amount: number | null) => (amount != null ? formatJobAmount(amount) : null);

/** One row in words, or null to leave it out. */
function posterLine(row: JobStoryRow, n: Names): string | null {
  const amt = money(row.amount);
  switch (row.kind) {
    case 'posted':
      return 'You posted the job';
    case 'chosen':
      return `You chose ${n.other}`;
    case 'card_held':
      return amt ? `Your ${amt} is held by Bounty` : 'Your money is held by Bounty';
    case 'paid_in':
      return amt ? `You paid ${amt} into Bounty` : 'You paid into Bounty';
    case 'submitted':
      return (row.revision ?? 0) > 0 ? `${n.Other} sent the work again` : `${n.Other} sent the finished work`;
    case 'sent_back':
      return `You asked ${n.other} for a change`;
    case 'approved':
      return 'You approved the work';
    case 'paid':
      return `Bounty released the money to ${n.other}`;
    case 'reported':
      return row.actor === 'you' ? S.disputeMine : S.disputeTheirs(n.Other);
    case 'reported_job':
      return 'You reported this job';
    case 'cancelled':
      return row.actor === 'you' ? 'You cancelled the job' : 'The job was cancelled';
    case 'refunded':
      return amt ? `Bounty returned ${amt} to you` : 'Bounty returned your money';
    default:
      return null; // offers are grouped by day; offer_closed is never the poster's
  }
}

function helperLine(row: JobStoryRow, n: Names): string | null {
  const amt = money(row.amount);
  switch (row.kind) {
    case 'posted':
      return `${n.Other} posted the job`;
    case 'offer':
      return row.actor === 'you' ? 'You made an offer' : null;
    case 'offer_closed':
      return 'Your offer closed';
    case 'chosen':
      return `${n.Other} chose you`;
    case 'card_held':
      return amt ? `${n.OtherS} ${amt} is held by Bounty` : `${n.OtherS} money is held by Bounty`;
    case 'paid_in':
      return amt ? `${n.Other} paid ${amt} into Bounty` : `${n.Other} paid into Bounty`;
    case 'submitted':
      return (row.revision ?? 0) > 0 ? 'You sent the work again' : 'You sent the finished work';
    case 'sent_back':
      return `${n.Other} asked for a change`;
    case 'approved':
      return `${n.Other} approved the work`;
    case 'paid':
      return amt ? `Bounty released ${amt} to you` : 'Bounty released your pay';
    case 'reported':
      return row.actor === 'you' ? S.disputeMine : S.disputeTheirs(n.Other);
    case 'reported_job':
      return 'You reported this job';
    case 'cancelled':
      return row.actor === 'poster' ? `${n.Other} cancelled the job` : 'The job was cancelled';
    case 'refunded':
      return `Bounty returned the money to ${n.other}`;
    default:
      return null;
  }
}

function talkLine(talk: FirstTalk, n: Names): string {
  return talk.mine ? `You messaged ${n.other}` : `${n.Other} messaged you`;
}

/** The server's rows (already in the server's order) as lines. */
export function storyFromEvents(input: {
  side: StorySide;
  rows: JobStoryRow[];
  otherName: string | null | undefined;
  firstTalk?: FirstTalk | null;
  now?: Date;
}): StoryLine[] {
  const now = input.now ?? new Date();
  const n = namesFor(input.side, input.otherName);
  const lines: (StoryLine & { at: string })[] = [];
  const rows = input.rows;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const when = row.isEstimate ? STORY_EARLIER : dayOf(row.at, now);

    // Poster: the offers of one day are one line, and only the chosen
    // helper is named (the server sends no one else's identity).
    if (row.kind === 'offer' && input.side === 'poster') {
      const sameDay: JobStoryRow[] = [row];
      while (i + 1 < rows.length && rows[i + 1].kind === 'offer' && dayOf(rows[i + 1].at, now) === dayOf(row.at, now)) {
        sameDay.push(rows[++i]);
      }
      const what =
        sameDay.length > 1
          ? `${sameDay.length} people made offers`
          : sameDay[0].actor === 'helper'
            ? `${n.Other} made an offer`
            : 'Someone made an offer';
      lines.push({ at: row.at, when, what });
      continue;
    }

    // "You chose Sam and paid $25 into Bounty": one moment, one line.
    const next = rows[i + 1];
    if (row.kind === 'chosen' && next?.kind === 'paid_in' && next.amount != null && dayOf(next.at, now) === dayOf(row.at, now)) {
      const amt = formatJobAmount(next.amount);
      lines.push({
        at: row.at,
        when,
        what: input.side === 'poster' ? `You chose ${n.other} and paid ${amt} into Bounty` : `${n.Other} chose you and paid ${amt} into Bounty`,
      });
      i++;
      continue;
    }

    const what = input.side === 'poster' ? posterLine(row, n) : helperLine(row, n);
    if (what) lines.push({ at: row.at, when, what });
  }

  // The first message, where it falls in time.
  if (input.firstTalk) {
    const talk = input.firstTalk;
    const line = { at: talk.at, when: dayOf(talk.at, now), what: talkLine(talk, n) };
    const t = new Date(talk.at).getTime();
    const at = lines.findIndex((l) => new Date(l.at).getTime() > t);
    if (line.when) lines.splice(at === -1 ? lines.length : at, 0, line);
  }

  return lines.filter((l) => l.when).map(({ when, what }) => ({ when, what }));
}

/**
 * The fallback when the event read fails: what the job's own records say
 * (posted, chosen, first message), as the poster page always did.
 */
export function storyFromTimestamps(input: {
  side: StorySide;
  postedAt: string | null | undefined;
  hiredAt: string | null | undefined;
  otherName: string | null | undefined;
  /** The amount paid into Bounty at the hire, when the job is paid that way. */
  paidOnHire?: number | null;
  firstTalk?: FirstTalk | null;
  now?: Date;
}): StoryLine[] {
  const now = input.now ?? new Date();
  const n = namesFor(input.side, input.otherName);
  const lines: StoryLine[] = [];
  const posted = formatJobDay(input.postedAt, now);
  if (posted) lines.push({ when: capitalize(posted), what: input.side === 'poster' ? 'You posted the job' : `${n.Other} posted the job` });
  const hired = formatJobDay(input.hiredAt, now);
  if (hired && input.otherName) {
    const amt = input.paidOnHire != null ? formatJobAmount(input.paidOnHire) : null;
    lines.push({
      when: capitalize(hired),
      what:
        input.side === 'poster'
          ? amt
            ? `You chose ${n.other} and paid ${amt} into Bounty`
            : `You chose ${n.other}`
          : `${n.Other} chose you`,
    });
  }
  const talk = input.firstTalk ? formatJobDay(input.firstTalk.at, now) : null;
  if (talk && input.firstTalk && input.otherName) {
    // Not "agreed Saturday": an agreed time isn't stored, only that they wrote.
    lines.push({ when: capitalize(talk), what: talkLine(input.firstTalk, n) });
  }
  return lines;
}

/**
 * The story to show: the server's when its read succeeded, the timestamps
 * only when it failed, and nothing while it is still loading.
 */
export function jobStory(input: {
  status: JobStoryStatus;
  side: StorySide;
  rows: JobStoryRow[];
  otherName: string | null | undefined;
  firstTalk?: FirstTalk | null;
  fallback: { postedAt: string | null | undefined; hiredAt: string | null | undefined; paidOnHire?: number | null };
  now?: Date;
}): StoryLine[] {
  if (input.status === 'ready') {
    return storyFromEvents({ side: input.side, rows: input.rows, otherName: input.otherName, firstTalk: input.firstTalk, now: input.now });
  }
  if (input.status === 'failed') {
    return storyFromTimestamps({ side: input.side, otherName: input.otherName, firstTalk: input.firstTalk, now: input.now, ...input.fallback });
  }
  return [];
}
