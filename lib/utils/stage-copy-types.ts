/**
 * Shapes shared by the Focus-first stage mappers (poster-stage-copy.ts and
 * hunter-stage-copy.ts). A mapper turns a job's resolved lifecycle into what
 * its workspace shows; the screen only binds each action key to a handler.
 */

/**
 * The money line's kind, as the handoff names it (`mkind`):
 * - none: nothing is held.
 * - held: Bounty holds the poster's money until they approve.
 * - released: released to the hunter's Bounty balance. Not "paid to a bank".
 * - warn: something about the money needs care (a payment still confirming).
 * - ph: an ops/policy answer the copy depends on is not decided yet.
 */
export type MoneyKind = 'none' | 'held' | 'released' | 'warn' | 'ph';

export interface StageMoney {
  kind: MoneyKind;
  text: string;
}

export type StageButtonKind = 'primary' | 'quiet' | 'secondary' | 'neutral' | 'text' | 'muted' | 'danger' | 'accent';

export interface StageAction<K extends string = string> {
  key: K;
  label: string;
  kind: StageButtonKind;
  /** MaterialIcons glyph name. */
  icon?: string;
  /** Draw an "or" divider just above this button: it is an alternative to the one before it. */
  orBefore?: boolean;
}

/**
 * Which moment of the job this is, the same word on every surface and, where
 * the moment is shared, on both sides (lib/utils/job-stage.ts). Screen ids
 * ("G", "H.7") name a layout; a stage key names the moment, so My Jobs, the
 * job page and the chat can be checked against each other
 * (__tests__/contract/job-stage-surfaces.test.ts).
 *
 *   posted              live, no offers (poster)
 *   choosing            offers are in (poster) / my offer is waiting (helper)
 *   payment_confirming  the poster's payment to hire is still confirming
 *   not_chosen          my offer didn't go ahead (helper)
 *   hired               chosen, not a word from the helper yet
 *   working             the helper is in touch, no work sent yet
 *   silent              no word from the helper past the threshold
 *   change_requested    the poster asked for a change
 *   reviewing           work sent, the poster is checking it
 *   paying              approved, the job row hasn't read back finished
 *   releasing           finished, the release is still settling
 *   finished            finished and released (or for honor)
 *   paused              a problem was reported
 *   cancel_requested    a request to cancel is open
 *   deadline_passed     the job's deadline went by
 *   closed              cancelled, taken down, removed, or no longer open to me
 */
export type StageKey =
  | 'posted'
  | 'choosing'
  | 'payment_confirming'
  | 'not_chosen'
  | 'hired'
  | 'working'
  | 'silent'
  | 'change_requested'
  | 'reviewing'
  | 'paying'
  | 'releasing'
  | 'finished'
  | 'paused'
  | 'cancel_requested'
  | 'deadline_passed'
  | 'closed';

export interface StageViewModel<K extends string = string> {
  /** The handoff's screen id ("C", "H.7"): used in tests and analytics. */
  screenId: string;
  /** The moment, as every surface names it. */
  stageKey: StageKey;
  /** Position on the five-step bar. */
  step: 1 | 2 | 3 | 4 | 5;
  /** "Step 2 of 5 · Choosing someone to help". */
  stage: string;
  now: string;
  means: string;
  money: StageMoney | null;
  after: string | null;
  /** The one next step, pinned under the thumb. Null when nothing is asked. */
  primary: StageAction<K> | null;
  /** At most two. */
  secondary: StageAction<K>[];
  /** Infrequent or destructive actions, collapsed under "Other options". */
  more: StageAction<K>[];
  /** "More" starts open (H.3: withdrawing is the one thing a hunter can do). */
  moreOpen?: boolean;
}

// ── The job chat's timeline cards ─────────────────────────────────────────

/** What one timeline card says (components/bounty-inbox/interactive-message-card.tsx). */
export interface ThreadCardCopy {
  label: string;
  title: string;
  subtitle?: string;
  cta?: string;
}

/** One card's facts, as each side's copy function reads them. */
export interface ThreadCardInput {
  kind: string;
  /** The viewer took this step. */
  mine: boolean;
  live: boolean;
  /** The card's action for the viewer, when it has one. */
  action: string | null;
  meta?: Record<string, unknown> | null;
  /** The other person's public name; null when it couldn't be found. */
  otherName: string | null;
  /** The job's own title. */
  title: string;
  amount: number | null | undefined;
  isForHonor: boolean;
  /** The release as the server reports it (completed jobs only). */
  paymentState?: 'released' | 'pending' | 'unknown' | null;
}
