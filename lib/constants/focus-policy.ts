/**
 * Ops and policy answers the Focus-first copy depends on (handoff tag "O").
 * None of them is decided yet, so none is shown to users.
 *
 * Where the poster handoff draws placeholder copy for an undecided answer
 * (J.2's refund destination and timing, the support reply time), the exact
 * designed wording lives here. It renders only when `showPlaceholders` is
 * switched on for a design review; in the app the unresolved sentence is left
 * out rather than shown with "{braces}" or filled with a made-up commitment.
 * Filling in a value here (after ops/policy sign-off) makes the sentence real.
 */
export const FOCUS_POLICY = {
  /** Design-review switch for the handoff's {placeholder} copy. Off in the app. */
  showPlaceholders: false,
  /** Q-PAY-1: where money goes if a dispute returns it to the poster. */
  disputeRefundDestination: null as string | null,
  /** Q-PAY-3: how long that takes. */
  disputeTimeframe: null as string | null,
  /** Q-OPS-2: how quickly support replies. */
  supportReplyTime: null as string | null,
  /**
   * Q-PRD-2: hours of silence before "You haven't heard from {helper}" (E.2).
   * Decided 2026-11-25: 48. Silence counts from the later of the hire and the
   * helper's last message they sent themselves (lib/utils/hired-phase.ts);
   * system cards and the poster's own messages never reset it. null turns
   * E.2 off. The handoff reuses the E.2 id for the quick confirm (4b), which
   * is a different screen: see quickConfirmSeconds.
   * TODO(E): featuring the job on My Jobs when it goes quiet needs the sender
   * of the last message on the conversation list.
   */
  silenceThresholdHours: 48 as number | null,
  /**
   * Q-ENG-1: whether the people not chosen are told when someone is chosen.
   * Until that notification exists (prompt 7), the hired stage says only that
   * their offers are closed; true adds "and they've been told".
   */
  othersToldOnHire: true,
  /**
   * When the not-chosen notice started (ISO time 20261128200000 was applied to
   * production). The hired stage says "and they've been told" only for hires
   * at or after it: the Hired stage lasts until the helper writes, so a job
   * hired before the notice existed would otherwise claim it too. Null (not
   * yet applied, or unknown): never says it. Set it in the same change that
   * records the production apply.
   */
  othersToldSince: null as string | null,
  /**
   * 4b: seconds before the quick confirm hires, and charges the balance or
   * saved card, by itself. Built at the product owner's direction (2026-11-23);
   * the handoff marks auto-confirming a payment as needing policy sign-off.
   *
   * null (decided 2026-11-29, fix/no-auto-hire, E2E audit "7s auto-hire"):
   * money moves only when the poster taps. 4b is off and every hire, from
   * every entry point, uses screen E ("Choose Ana" / "Not yet"). With null,
   * QuickConfirm never counts down and the gate drops any 'timeout' confirm,
   * so nothing can hire or charge on a timer (accept-funding-gate.test.tsx,
   * "no auto-hire").
   */
  quickConfirmSeconds: null as number | null,
  /**
   * E2E-17 / trust-spine T6: hours the poster has to check work the helper
   * sent before a person at Bounty takes it over. When set, both job pages
   * show the deadline (H on the poster side, H.9 on the helper's); null hides
   * it there and everywhere else REVIEW_WINDOW_ENABLED gates (that flag is
   * derived from this value).
   *
   * Must equal completion_review_policy.window_hours (72 on staging since
   * 2026-10-20). What the server does, and so all the copy may say:
   * fn_process_completion_review_window (cron every 15 min, migration
   * 20261002120100) reminds the poster at +24h and +48h; at the deadline it
   * opens a trust_review_queue item, pages Bounty's admins and tells both
   * people support is reviewing. It never approves, releases or refunds
   * anything, and the poster can still approve or ask for a change.
   * Set it once the same cron is confirmed live on production.
   */
  reviewWindow: null as number | null,
};

/** The handoff's wording for J.2, with its placeholders. */
export const J2_MONEY_PLACEHOLDER = 'If money comes back to you: {refund destination}, within {timeframe}.';
export const REPLY_TIME_PLACEHOLDER = "We'll reply by email within {reply time}.";

/**
 * Stage B's nudge ("A clear photo and a few details can help people decide")
 * appears this long after posting with no offers. The handoff's proposal,
 * pending product validation.
 */
export const NUDGE_AFTER_HOURS = 48;
