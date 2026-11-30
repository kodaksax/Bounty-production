/**
 * The Wallet's words and amounts, as pure functions of what was loaded.
 *
 * The helper side comes first for anyone who has helped: what is on the way
 * (money Bounty holds for jobs they were chosen for), what is ready to move to
 * their bank, and how to set up where it goes. Adding money and the cards
 * used to pay move to "Paying for jobs", shown to anyone who has posted.
 *
 * Every take-home is calculateHunterEarnings' (via describeTakeHome's
 * rounding, prompt 6), so the Wallet, the offer sheet and the server's
 * release agree to the cent.
 */
import { calculateHunterEarnings, PLATFORM_FEE_PERCENT } from '../constants/fees';
import { firstName, formatJobDay } from '../my-jobs/format';
import { formatCents } from '../utils/hunter-stage-copy';
import type { WalletTransactionRecord } from '../wallet-context';

// ── Held jobs ("On the way to you") ─────────────────────────────────────

/** The helper's part in a held job, from their latest completion submission. */
export type HeldJobStage = 'working' | 'submitted' | 'changes_requested' | 'releasing';

export interface HeldJobInput {
  id: string;
  title: string | null | undefined;
  amount: number | null | undefined;
  posterName: string | null | undefined;
  /** completion_submissions.status of the latest submission, if any. */
  submissionStatus?: string | null;
  /** Approved, and Bounty's transfer to the helper hasn't landed yet (v2 release_pending). */
  releasing?: boolean;
}

export interface HeldJobLine {
  id: string;
  title: string;
  /** What the helper gets for this job, to the cent ("$23.75"). */
  net: string;
  /** "Waiting for Lee to approve" and the like. */
  detail: string;
  stage: HeldJobStage;
}

export interface OnTheWay {
  label: string;
  /** Sum of each job's take-home ("$66.50"). */
  amount: string;
  /** "2 jobs waiting for approval". */
  countLine: string;
  /** "Bounty is holding $70.00 for these jobs. You get it, less Bounty's 8% fee, when each is approved." */
  explainer: string;
  jobs: HeldJobLine[];
  netCents: number;
}

export function heldJobStage(submissionStatus: string | null | undefined): HeldJobStage {
  const s = (submissionStatus ?? '').toLowerCase();
  // Approved while the money is still held: the release is under way (or
  // being retried). It used to fall through to "Paid when Lee approves your
  // work", after Lee had approved.
  if (s === 'approved') return 'releasing';
  if (s === 'revision_requested') return 'changes_requested';
  if (s === 'pending') return 'submitted';
  return 'working';
}

function heldJobDetail(stage: HeldJobStage, posterName: string | null | undefined): string {
  const poster = firstName(posterName) ?? 'the poster';
  const Poster = firstName(posterName) ?? 'The poster';
  switch (stage) {
    case 'releasing':
      return `${Poster} approved. Bounty is sending it to your wallet`;
    case 'submitted':
      return `Waiting for ${poster} to approve`;
    case 'changes_requested':
      return `${Poster} asked for a change`;
    default:
      return `Paid when ${poster} approves your work`;
  }
}

function plural(n: number, one: string, many: string) {
  return n === 1 ? `1 ${one}` : `${n} ${many}`;
}

/**
 * "On the way to you $66.50 · 2 jobs waiting for approval", or null when no
 * money is held for the helper. Each job's take-home is rounded on its own,
 * the way each release is, then summed.
 */
export function describeOnTheWay(jobs: HeldJobInput[]): OnTheWay | null {
  const lines: HeldJobLine[] = [];
  let netCents = 0;
  let grossCents = 0;
  for (const job of jobs) {
    const split = calculateHunterEarnings(job.amount);
    if (split.gross <= 0) continue;
    netCents += Math.round(split.net * 100);
    grossCents += Math.round(split.gross * 100);
    const stage: HeldJobStage = job.releasing ? 'releasing' : heldJobStage(job.submissionStatus);
    lines.push({
      id: job.id,
      title: job.title?.trim() || 'A job',
      net: formatCents(split.net),
      detail: heldJobDetail(stage, job.posterName),
      stage,
    });
  }
  if (lines.length === 0) return null;

  const waiting = lines.filter((l) => l.stage === 'submitted').length;
  const releasing = lines.filter((l) => l.stage === 'releasing').length;
  const n = lines.length;
  const countLine =
    releasing === n
      ? `${plural(n, 'job', 'jobs')} approved · on the way to your wallet`
      : waiting === n
        ? `${plural(n, 'job', 'jobs')} waiting for approval`
        : waiting > 0
          ? `${plural(n, 'job', 'jobs')} · ${waiting} waiting for approval`
          : `${plural(n, 'job', 'jobs')} · paid when approved`;

  const these = n === 1 ? 'this job' : 'these jobs';
  const each = n === 1 ? 'it is' : 'each is';
  return {
    label: 'On the way to you',
    amount: formatCents(netCents / 100),
    countLine,
    explainer: `Bounty is holding ${formatCents(grossCents / 100)} for ${these}. You get it, less Bounty's ${PLATFORM_FEE_PERCENT}% fee, when ${each} approved.`,
    jobs: lines,
    netCents,
  };
}

/**
 * "On the way to you $0.00" for a helper with nothing held yet: the line is
 * always there, so a first-time helper learns where a job's money will show
 * before they have any (Whole-Job Test rerun: "Pending $0.00" while $45 was
 * held read as "nothing coming").
 */
export const ON_THE_WAY_EMPTY = {
  label: 'On the way to you',
  amount: '$0.00',
  countLine: "Nothing yet. When someone hires you, what you'll get shows here.",
} as const;

// ── "Ready to take out" ─────────────────────────────────────────────────

/**
 * The standard withdrawal: POST /connect/transfer moves the full amount
 * (p_instant_fee_amount null; nothing is deducted), and the Withdraw screen
 * and its confirm sheet quote 1–3 business days. Instant cash out is the one
 * that costs: an estimated 1% (at least $0.50, INSTANT_PAYOUT_FEE_* in
 * supabase/functions/connect), set by Stripe, quoted on that screen.
 */
export const STANDARD_WITHDRAWAL_ARRIVAL = '1–3 business days';

export const READY_TO_MOVE = {
  label: 'Ready to take out',
  button: 'Move to my bank',
  arrival: `Arrives in ${STANDARD_WITHDRAWAL_ARRIVAL}. No fee.`,
  /** Instead of the button while there's no bank added (the bank card follows). */
  afterSetup: 'You can move it to your bank once you add your bank below.',
} as const;

/**
 * The third line: how money reaches the bank, for a helper whose bank is
 * already added. (Without one, the bank card says it instead.)
 */
export const TO_YOUR_BANK = {
  label: 'How it reaches your bank',
  text: `Tap Move to my bank. It arrives in ${STANDARD_WITHDRAWAL_ARRIVAL}. No fee.`,
} as const;

// ── Payout setup card ───────────────────────────────────────────────────

/**
 * What Stripe asks for when the helper sets up payouts, from the account
 * Bounty creates (supabase/functions/connect: create-account-session and
 * create-account-link): an Express account, US, business_type individual,
 * card_payments + transfers, default (currently_due) collection.
 *
 * Stripe's currently_due fields for that setup (Accounts v1, US platform):
 * individual first/last name, email, phone, dob, address (no PO box),
 * ssn_last_4, business_profile.mcc, business_profile.url or
 * product_description, statement descriptor, tos_acceptance and
 * external_account. Source:
 * https://docs.stripe.com/connect/required-verification-information?accountSetupKeys=account-setup-A&account-setup-A%5BapiVersion%5D=v1&account-setup-A%5BplatformCountry%5D=US&account-setup-A%5BaccountCountry%5D=US&account-setup-A%5BdashboardType%5D=express&account-setup-A%5BtosType%5D=full&account-setup-A%5BlegalEntityType%5D=individual&account-setup-A%5Bcapabilities%5D=card_payments%2Ctransfers
 *
 * Name and email are listed but Bounty fills them in where it has them; the
 * statement descriptor and terms are Stripe's own steps. What's left for the
 * helper to have ready is below. Check against Stripe's screen before
 * changing it.
 */
export const PAYOUT_SETUP_NEEDS =
  "You'll need your phone, date of birth, home address (not a PO box), the last 4 digits of your Social Security number, and your bank's routing and account numbers. Stripe also asks what kind of work you do.";

export interface PayoutSetupCopy {
  /** Section label shared with the set-up state: the third Wallet line. */
  label: string;
  title: string;
  time: string;
  needs: string;
  who: string;
  button: string;
}

/**
 * "Add your bank so we can send your $65.15" (Whole-Job Test rerun: "Stripe
 * Connect Required · Complete Onboarding" stopped 2 of 2 first-time helpers).
 * `amount` is what the helper has coming and ready ("$65.15"); without one
 * (nothing yet, or still loading) the title says "pay you".
 */
export function describePayoutSetup(hasStartedAccount: boolean, amount?: string | null): PayoutSetupCopy {
  const what = amount ? `send your ${amount}` : 'pay you';
  return {
    label: TO_YOUR_BANK.label,
    title: hasStartedAccount ? `Finish adding your bank so we can ${what}` : `Add your bank so we can ${what}`,
    time: 'Takes about 5 minutes, once. After that, money you move arrives in 1–3 business days.',
    needs: PAYOUT_SETUP_NEEDS,
    who: 'Stripe, the payments company Bounty uses, asks for these to check it’s you and to send money to your bank.',
    button: hasStartedAccount ? 'Finish adding my bank' : 'Add my bank',
  };
}

/** "$65.15" from cents, or null for nothing. */
export function payoutSetupAmount(cents: number | null | undefined): string | null {
  return cents != null && Number.isFinite(cents) && cents > 0 ? formatCents(cents / 100) : null;
}

/**
 * Show the setup card only once the account check has answered and it says
 * payouts aren't on. Loading and failed checks show nothing: "set up" for
 * someone who already did would send them through Stripe again.
 */
export function shouldShowPayoutSetup(e: {
  loading: boolean;
  error: string | null;
  isFullyOnboarded: boolean;
}): boolean {
  return !e.loading && !e.error && !e.isFullyOnboarded;
}

// ── Section order ───────────────────────────────────────────────────────

export type WalletSection = 'helper' | 'paying';

/**
 * Helper side first for anyone with helper activity; "Paying for jobs" only
 * for people who have posted. Someone who has done neither sees the helper
 * side: it's where a first job's money will appear.
 */
export function walletSections(args: { helperActivity: boolean; hasPosted: boolean }): WalletSection[] {
  if (args.helperActivity) return args.hasPosted ? ['helper', 'paying'] : ['helper'];
  return args.hasPosted ? ['paying'] : ['helper'];
}

// ── History rows ────────────────────────────────────────────────────────

export interface HistoryJob {
  title: string | null;
  posterName: string | null;
}

export interface HistoryRow {
  title: string;
  /** "Paid by Lee · Today", "Today". */
  detail: string;
  /** "+$23.75" / "−$25.00". */
  amount: string;
  positive: boolean;
}

/** "Escrow for bounty: Pick up my dry cleaning" → "Pick up my dry cleaning"; ids → null. */
export function titleFromDescription(description: string | null | undefined): string | null {
  const d = description?.trim();
  if (!d) return null;
  const m = d.match(/^(?:Escrow|Refund|Payment) for bounty:?\s*(.+)$/i);
  const rest = (m ? m[1] : d).trim();
  // "Payment for bounty b2f8c0e0-…" and "Refund for bounty <id>: reason" carry an id, not a name.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(rest)) return null;
  return m ? rest : null;
}

function dayWord(date: Date, now: Date): string {
  const d = formatJobDay(date.toISOString(), now);
  if (!d) return '';
  return d.charAt(0).toUpperCase() + d.slice(1);
}

/**
 * "Paid for: Pick up my dry cleaning · Paid by Lee · Today +$23.75" (E2E-18).
 * Never prints a raw id: the job's title comes from the job (`jobs`, read by
 * bounty_id) or the row's own "for bounty: <title>" text, else "a job".
 */
export function describeHistoryRow(
  tx: WalletTransactionRecord,
  jobs: Map<string, HistoryJob>,
  now: Date = new Date()
): HistoryRow {
  const job = tx.details.bounty_id != null ? jobs.get(String(tx.details.bounty_id)) : undefined;
  const title = job?.title?.trim() || titleFromDescription(tx.details.title) || null;
  const jobName = title ?? 'a job';
  const poster = firstName(job?.posterName ?? null);
  const day = dayWord(tx.date, now);
  const positive = tx.amount > 0;
  const amount = `${positive ? '+' : '−'}${formatCents(Math.abs(tx.amount))}`;
  const withDay = (lead: string | null) => [lead, day].filter(Boolean).join(' · ');

  switch (tx.type) {
    case 'release':
    case 'bounty_received':
      return { title: `Paid for: ${jobName}`, detail: withDay(poster ? `Paid by ${poster}` : null), amount, positive };
    case 'escrow':
    case 'bounty_posted':
      return { title: `Held for: ${jobName}`, detail: withDay('Bounty holds it until you approve'), amount, positive };
    case 'refund':
      return { title: `Refund: ${jobName}`, detail: withDay(null), amount, positive };
    case 'bounty_completed':
      return { title: `Paid out: ${jobName}`, detail: withDay(null), amount, positive };
    case 'platform_fee':
      return { title: `Bounty's fee: ${jobName}`, detail: withDay(null), amount, positive };
    case 'deposit':
      return { title: 'Added money', detail: withDay(null), amount, positive };
    case 'withdrawal':
      return { title: 'Moved to your bank', detail: withDay(null), amount, positive };
    default:
      return { title: 'Wallet', detail: withDay(null), amount, positive };
  }
}
