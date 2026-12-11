// lib/admin/moneyClient.ts - reads for the admin Money section (FIN-12, FIN-14, FIN-15, FIN-08).
//
// Every read is one admin_money_* RPC (supabase/migrations/20261211200200).
// They are SECURITY DEFINER and gated by admin_assert_role(), so the screen
// needs no table policies; bounty_payments also gained an admin SELECT policy
// (20261211200100) for ad-hoc reads.
//
// A failed read is returned as { ok: false, error } and shown as
// "Couldn't check <source>", never as an empty list or $0.
import { Platform, Share } from 'react-native';
import { supabase } from '../supabase';

export const MONEY_CLASSES = ['external', 'internal', 'unknown', 'all'] as const;
export type MoneyClass = (typeof MONEY_CLASSES)[number];

export const MONEY_TABS = ['held', 'releases', 'funding', 'disputes', 'reconciliation'] as const;
export type MoneyTab = (typeof MONEY_TABS)[number];

export const MONEY_TAB_LABELS: Record<MoneyTab, string> = {
  held: 'Held',
  releases: 'Releases & payouts',
  funding: 'Funding',
  disputes: 'Disputes',
  reconciliation: 'Reconciliation',
};

export const MONEY_CLASS_LABELS: Record<MoneyClass, string> = {
  external: 'Customers',
  internal: 'Internal & test',
  unknown: 'Deleted accounts',
  all: 'Everyone',
};

export type Read<T> = { ok: true; data: T } | { ok: false; error: string };

// ─── row types ────────────────────────────────────────────────────────────

export interface HeldRow {
  bountyId: string;
  title: string | null;
  cls: string;
  bountyStatus: string;
  posterId: string | null;
  posterName: string | null;
  helperId: string | null;
  helperName: string | null;
  reason: string;
  architecture: 'v1' | 'v2' | 'v3';
  held: number;
  heldSince: string | null;
  daysHeld: number | null;
  needsRefundDecision: boolean;
  refundDecisionReason: string | null;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
}

export interface ReleaseRow {
  architecture: 'v1' | 'v2' | 'v3';
  rowId: string;
  bountyId: string | null;
  title: string | null;
  cls: string;
  helperId: string | null;
  helperName: string | null;
  gross: number | null;
  fee: number | null;
  net: number | null;
  feeRate: number | null;
  /** null before the 8% rule (2026-07-13); false when the fee is off or missing. */
  feeExpected: boolean | null;
  status: string;
  settlementState: string | null;
  stripeTransferId: string | null;
  stripeChargeId: string | null;
  failureCode: string | null;
  releaseProof: string | null;
  releaseVerified: boolean;
  helperCashedOut: boolean | null;
  createdAt: string;
}

export interface PayoutRow {
  transactionId: string;
  userId: string | null;
  userName: string | null;
  cls: string;
  amount: number;
  status: string;
  settlementState: string | null;
  stripeTransferId: string | null;
  stripePayoutId: string | null;
  stripePayoutStatus: string | null;
  stripeConnectAccountId: string | null;
  payoutMethod: string | null;
  failureCode: string | null;
  transferStatus: string | null;
  retryCount: number | null;
  balanceNow: number | null;
  withdrawableNow: number | null;
  accountStatus: string | null;
  balanceFrozen: boolean | null;
  openFindings: number;
  createdAt: string;
  canForceRetry: boolean;
  canMarkSettled: boolean;
  canReverseTransfer: boolean;
}

export interface FundingRow {
  source: 'wallet_deposit' | 'card_payment_v2' | 'card_payment_v3' | string;
  rowId: string;
  userId: string | null;
  userName: string | null;
  bountyId: string | null;
  cls: string;
  amount: number;
  status: string;
  settlementState: string | null;
  stripePaymentIntentId: string | null;
  stripeChargeId: string | null;
  stripeRefundId: string | null;
  refundedInStripe: boolean;
  refundedInLedger: boolean;
  radarRiskLevel: string | null;
  radarRiskScore: number | null;
  radarOutcome: string | null;
  createdAt: string;
}

export interface DisputeRow {
  source: 'job_dispute' | 'chargeback' | 'chargeback_v2' | string;
  disputeId: string;
  bountyId: string | null;
  title: string | null;
  cls: string;
  status: string;
  stage: string | null;
  amount: number | null;
  openedAt: string | null;
  ageDays: number | null;
  isOpen: boolean;
  escalated: boolean;
  stripeDisputeId: string | null;
  stripePaymentIntentId: string | null;
  resolvedAt: string | null;
}

export interface WalletBucket {
  balance: number;
  withdrawable: number;
  accounts: number;
}

export interface MoneySummary {
  liquidity: Read<{
    stripe: { available: number; pending: number; capturedAt: string; ageMinutes: number } | null;
    stripeError: string | null;
    wallets: Record<'external' | 'external_restricted' | 'internal', WalletBucket | undefined>;
  }>;
  fee: Read<{
    expectedRate: number;
    checked: number;
    atExpected: number;
    below: number;
    above: number;
    missing: number;
    minRate: number | null;
    maxRate: number | null;
    latestAt: string | null;
  }>;
  held: Read<{ total: number; bounties: number; bountiesWithMoney: number }>;
}

// ─── mapping ──────────────────────────────────────────────────────────────

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

export function mapHeld(r: any): HeldRow {
  return {
    bountyId: String(r.bounty_id),
    title: str(r.title),
    cls: String(r.cls ?? 'unknown'),
    bountyStatus: String(r.bounty_status ?? ''),
    posterId: str(r.poster_id),
    posterName: str(r.poster_name),
    helperId: str(r.helper_id),
    helperName: str(r.helper_name),
    reason: String(r.reason ?? ''),
    architecture: (r.architecture ?? 'v1') as HeldRow['architecture'],
    held: num(r.held) ?? 0,
    heldSince: str(r.held_since),
    daysHeld: num(r.days_held),
    needsRefundDecision: r.needs_refund_decision === true,
    refundDecisionReason: str(r.refund_decision_reason),
    stripePaymentIntentId: str(r.stripe_payment_intent_id),
    stripeChargeId: str(r.stripe_charge_id),
  };
}

export function mapRelease(r: any): ReleaseRow {
  return {
    architecture: (r.architecture ?? 'v1') as ReleaseRow['architecture'],
    rowId: String(r.row_id),
    bountyId: str(r.bounty_id),
    title: str(r.title),
    cls: String(r.cls ?? 'unknown'),
    helperId: str(r.helper_id),
    helperName: str(r.helper_name),
    gross: num(r.gross),
    fee: num(r.fee),
    net: num(r.net),
    feeRate: num(r.fee_rate),
    feeExpected: typeof r.fee_expected === 'boolean' ? r.fee_expected : null,
    status: String(r.status ?? ''),
    settlementState: str(r.settlement_state),
    stripeTransferId: str(r.stripe_transfer_id),
    stripeChargeId: str(r.stripe_charge_id),
    failureCode: str(r.failure_code),
    releaseProof: str(r.release_proof),
    releaseVerified: r.release_verified === true,
    helperCashedOut: typeof r.helper_cashed_out === 'boolean' ? r.helper_cashed_out : null,
    createdAt: String(r.created_at),
  };
}

export function mapPayout(r: any): PayoutRow {
  return {
    transactionId: String(r.transaction_id),
    userId: str(r.user_id),
    userName: str(r.user_name),
    cls: String(r.cls ?? 'unknown'),
    amount: num(r.amount) ?? 0,
    status: String(r.status ?? ''),
    settlementState: str(r.settlement_state),
    stripeTransferId: str(r.stripe_transfer_id),
    stripePayoutId: str(r.stripe_payout_id),
    stripePayoutStatus: str(r.stripe_payout_status),
    stripeConnectAccountId: str(r.stripe_connect_account_id),
    payoutMethod: str(r.payout_method),
    failureCode: str(r.failure_code),
    transferStatus: str(r.transfer_status),
    retryCount: num(r.retry_count),
    balanceNow: num(r.balance_now),
    withdrawableNow: num(r.withdrawable_now),
    accountStatus: str(r.account_status),
    balanceFrozen: typeof r.balance_frozen === 'boolean' ? r.balance_frozen : null,
    openFindings: num(r.open_findings) ?? 0,
    createdAt: String(r.created_at),
    canForceRetry: r.can_force_retry === true,
    canMarkSettled: r.can_mark_settled === true,
    canReverseTransfer: r.can_reverse_transfer === true,
  };
}

export function mapFunding(r: any): FundingRow {
  return {
    source: String(r.source ?? ''),
    rowId: String(r.row_id),
    userId: str(r.user_id),
    userName: str(r.user_name),
    bountyId: str(r.bounty_id),
    cls: String(r.cls ?? 'unknown'),
    amount: num(r.amount) ?? 0,
    status: String(r.status ?? ''),
    settlementState: str(r.settlement_state),
    stripePaymentIntentId: str(r.stripe_payment_intent_id),
    stripeChargeId: str(r.stripe_charge_id),
    stripeRefundId: str(r.stripe_refund_id),
    refundedInStripe: r.refunded_in_stripe === true,
    refundedInLedger: r.refunded_in_ledger === true,
    radarRiskLevel: str(r.radar_risk_level),
    radarRiskScore: num(r.radar_risk_score),
    radarOutcome: str(r.radar_outcome),
    createdAt: String(r.created_at),
  };
}

export function mapDispute(r: any): DisputeRow {
  return {
    source: String(r.source ?? ''),
    disputeId: String(r.dispute_id),
    bountyId: str(r.bounty_id),
    title: str(r.title),
    cls: String(r.cls ?? 'unknown'),
    status: String(r.status ?? ''),
    stage: str(r.stage),
    amount: num(r.amount),
    openedAt: str(r.opened_at),
    ageDays: num(r.age_days),
    isOpen: r.is_open === true,
    escalated: r.escalated === true,
    stripeDisputeId: str(r.stripe_dispute_id),
    stripePaymentIntentId: str(r.stripe_payment_intent_id),
    resolvedAt: str(r.resolved_at),
  };
}

function readPart<T>(part: any, map: (p: any) => T): Read<T> {
  if (!part || part.ok !== true) return { ok: false, error: String(part?.error ?? 'no answer') };
  return { ok: true, data: map(part) };
}

export function mapSummary(raw: any): MoneySummary {
  return {
    liquidity: readPart(raw?.liquidity, (p) => ({
      stripe: p.stripe
        ? {
            available: num(p.stripe.available) ?? 0,
            pending: num(p.stripe.pending) ?? 0,
            capturedAt: String(p.stripe.captured_at),
            ageMinutes: num(p.stripe.age_minutes) ?? 0,
          }
        : null,
      stripeError: str(p.stripe_error),
      wallets: {
        external: bucket(p.wallets?.external),
        external_restricted: bucket(p.wallets?.external_restricted),
        internal: bucket(p.wallets?.internal),
      },
    })),
    fee: readPart(raw?.fee, (p) => ({
      expectedRate: num(p.expected_rate) ?? 0.08,
      checked: num(p.checked) ?? 0,
      atExpected: num(p.at_expected) ?? 0,
      below: num(p.below) ?? 0,
      above: num(p.above) ?? 0,
      missing: num(p.missing) ?? 0,
      minRate: num(p.min_rate),
      maxRate: num(p.max_rate),
      latestAt: str(p.latest_at),
    })),
    held: readPart(raw?.held, (p) => ({
      total: num(p.total) ?? 0,
      bounties: num(p.bounties) ?? 0,
      bountiesWithMoney: num(p.bounties_with_money) ?? 0,
    })),
  };
}

function bucket(b: any): WalletBucket | undefined {
  if (!b) return undefined;
  return { balance: num(b.balance) ?? 0, withdrawable: num(b.withdrawable) ?? 0, accounts: num(b.accounts) ?? 0 };
}

// ─── reads ────────────────────────────────────────────────────────────────

async function call<T>(fn: string, args: Record<string, unknown>, map: (r: any) => T): Promise<Read<T[]>> {
  try {
    const { data, error } = await supabase.rpc(fn, args);
    if (error) return { ok: false, error: error.message || fn };
    return { ok: true, data: (Array.isArray(data) ? data : []).map(map) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export const moneyClient = {
  held: (cls: MoneyClass) => call('admin_money_held', { p_class: cls }, mapHeld),
  releases: (cls: MoneyClass, limit = 200) => call('admin_money_releases', { p_class: cls, p_limit: limit }, mapRelease),
  payouts: (cls: MoneyClass, limit = 200) => call('admin_money_payouts', { p_class: cls, p_limit: limit }, mapPayout),
  funding: (cls: MoneyClass, limit = 200) => call('admin_money_funding', { p_class: cls, p_limit: limit }, mapFunding),
  disputes: (cls: MoneyClass, limit = 200) => call('admin_money_disputes', { p_class: cls, p_limit: limit }, mapDispute),
  async summary(cls: MoneyClass, feeN = 20): Promise<Read<MoneySummary>> {
    try {
      const { data, error } = await supabase.rpc('admin_money_summary', { p_class: cls, p_fee_n: feeN });
      if (error) return { ok: false, error: error.message || 'admin_money_summary' };
      return { ok: true, data: mapSummary(data) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  },
};

// ─── words ────────────────────────────────────────────────────────────────

/** Plain words for fn_bounty_unsettled_escrow_reason(). */
export function heldReasonLabel(reason: string): string {
  if (reason === 'wallet_escrow_held') return 'Wallet escrow';
  if (reason === 'v3_funding_held') return 'Card hold (v3)';
  if (reason.startsWith('stripe_payment_')) {
    const s = reason.slice('stripe_payment_'.length);
    const words: Record<string, string> = {
      pending_payment: 'Card payment not finished',
      authorized: 'Card authorized, not captured',
      captured: 'Card charged, not released',
      release_pending: 'Transfer requested, Stripe hasn’t confirmed',
      refund_pending: 'Refund started, Stripe hasn’t confirmed',
      disputed: 'Card payment disputed',
      failed: 'Transfer failed or reversed',
    };
    return words[s] ?? `Card payment: ${s.replace(/_/g, ' ')}`;
  }
  return reason.replace(/_/g, ' ');
}

export function feeRateLabel(rate: number | null): string {
  return rate == null ? '—' : `${(rate * 100).toFixed(rate * 100 % 1 === 0 ? 0 : 1)}%`;
}

// ─── Stripe link-outs ─────────────────────────────────────────────────────

/** Test-mode keys mean test-mode dashboard links. */
export function stripeDashboardBase(publishableKey = process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? ''): string {
  return publishableKey.startsWith('pk_test') ? 'https://dashboard.stripe.com/test' : 'https://dashboard.stripe.com';
}

/** Dashboard URL for a Stripe object id, or null when the id has no page. */
export function stripeLink(id: string | null | undefined, opts: { account?: string | null; base?: string } = {}): string | null {
  if (!id) return null;
  const base = opts.base ?? stripeDashboardBase();
  if (id.startsWith('pi_')) return `${base}/payments/${id}`;
  if (id.startsWith('ch_') || id.startsWith('py_')) return `${base}/payments/${id}`;
  if (id.startsWith('tr_')) return `${base}/connect/transfers/${id}`;
  if (id.startsWith('re_')) return `${base}/refunds/${id}`;
  if (id.startsWith('dp_') || id.startsWith('du_')) return `${base}/disputes/${id}`;
  if (id.startsWith('acct_')) return `${base}/connect/accounts/${id}`;
  // A payout lives on the helper's connected account.
  if (id.startsWith('po_')) return opts.account ? `${base}/connect/accounts/${opts.account}/payouts/${id}` : null;
  return null;
}

// ─── CSV ──────────────────────────────────────────────────────────────────

export interface CsvColumn<T> {
  header: string;
  value: (row: T) => string | number | boolean | null | undefined;
}

function csvCell(v: string | number | boolean | null | undefined): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Spreadsheet formula injection: a cell that starts with = + - @ is data, not a formula.
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv<T>(rows: readonly T[], columns: readonly CsvColumn<T>[]): string {
  const lines = [columns.map((c) => csvCell(c.header)).join(',')];
  for (const row of rows) lines.push(columns.map((c) => csvCell(c.value(row))).join(','));
  return lines.join('\r\n') + '\r\n';
}

/** Web: download a file. Native: the share sheet with the CSV text. */
export async function exportCsv(filename: string, csv: string): Promise<void> {
  if (Platform.OS === 'web' && typeof document !== 'undefined') {
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return;
  }
  await Share.share({ title: filename, message: csv });
}
