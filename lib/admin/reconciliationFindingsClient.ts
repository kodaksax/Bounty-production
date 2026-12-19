// Reconciliation findings and the 15-minute report, for the Reconciliation
// screen. Backed by admin RPCs from
// supabase/migrations/20261208043834_reconciliation_findings_lifecycle.sql
// (FIN-09):
//
//   admin_reconciliation_status()                    last report + open counts
//   admin_list_reconciliation_findings(cat, state)   'money' | 'listing', 'open' | 'resolved'
//   admin_ack_reconciliation_finding(id, note)       seen; stays open
//   admin_resolve_reconciliation_finding(id, note)   closed; note required
//
// Acknowledge and resolve are different: acknowledging says "I have it" and
// keeps the finding open (it still counts as money at risk); resolving closes
// it. Withdrawal findings also close by themselves once the withdrawal is paid
// out in Stripe.
import { supabase } from '../supabase';

export type FindingCategory = 'money' | 'listing';
export type FindingSeverity = 'critical' | 'warning' | 'info';

export interface ReconciliationFinding {
  id: string;
  findingType: string;
  category: FindingCategory;
  severity: FindingSeverity;
  userId: string | null;
  details: Record<string, unknown>;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  occurrenceCount: number;
  acknowledgedAt: string | null;
  acknowledgeNote: string | null;
  resolvedAt: string | null;
  resolvedBy: string | null;
  resolution: string | null;
  autoResolvedAt: string | null;
}

export interface ReconciliationReport {
  runAt: string;
  health: 'GREEN' | 'YELLOW' | 'RED' | string;
  /** null for runs before compared_items was recorded. */
  comparedItems: number | null;
  accountsChecked: number | null;
  error: string | null;
  minutesSince: number | null;
  stale: boolean;
  notChecked: boolean;
}

export interface ReconciliationStatus {
  lastReport: ReconciliationReport | null;
  counts: {
    moneyOpen: number;
    moneyCritical: number;
    moneyWarning: number;
    moneyInfo: number;
    moneyAcknowledged: number;
    moneyNeedsSomeone: number;
    listingOpen: number;
  };
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => (v == null ? null : num(v));
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

export function mapFinding(raw: Record<string, any>): ReconciliationFinding {
  return {
    id: String(raw.id),
    findingType: String(raw.finding_type ?? ''),
    category: raw.category === 'listing' ? 'listing' : 'money',
    severity: (['critical', 'warning', 'info'].includes(raw.severity) ? raw.severity : 'warning') as FindingSeverity,
    userId: str(raw.user_id),
    details: raw.details && typeof raw.details === 'object' ? raw.details : {},
    firstSeenAt: str(raw.first_seen_at) ?? str(raw.run_at),
    lastSeenAt: str(raw.last_seen_at) ?? str(raw.run_at),
    occurrenceCount: num(raw.occurrence_count) || 1,
    acknowledgedAt: str(raw.acknowledged_at),
    acknowledgeNote: str(raw.acknowledge_note),
    resolvedAt: str(raw.resolved_at),
    resolvedBy: str(raw.resolved_by),
    resolution: str(raw.resolution),
    autoResolvedAt: str(raw.auto_resolved_at),
  };
}

export function mapStatus(raw: Record<string, any>): ReconciliationStatus {
  const r = raw?.last_report;
  const c = raw?.counts ?? {};
  return {
    lastReport: r
      ? {
          runAt: String(r.run_at),
          health: String(r.health ?? ''),
          comparedItems: numOrNull(r.compared_items),
          accountsChecked: numOrNull(r.accounts_checked),
          error: str(r.error),
          minutesSince: numOrNull(r.minutes_since),
          stale: r.stale === true,
          notChecked: r.not_checked === true,
        }
      : null,
    counts: {
      moneyOpen: num(c.money_open),
      moneyCritical: num(c.money_critical),
      moneyWarning: num(c.money_warning),
      moneyInfo: num(c.money_info),
      moneyAcknowledged: num(c.money_acknowledged),
      moneyNeedsSomeone: num(c.money_needs_someone),
      listingOpen: num(c.listing_open),
    },
  };
}

export type StatusTone = 'success' | 'warning' | 'error' | 'neutral';

/**
 * One line for the last 15-minute check. GREEN over 0 items is "Not checked",
 * never a pass; a run that did not record its count says so.
 */
export function describeReport(report: ReconciliationReport | null): { label: string; detail: string; tone: StatusTone } {
  if (!report) {
    return { label: 'Never run', detail: 'No 15-minute reconciliation report exists yet.', tone: 'error' };
  }
  const n = report.comparedItems;
  const compared =
    n == null ? 'items compared not recorded' : `compared ${n.toLocaleString()} item${n === 1 ? '' : 's'}`;
  const ago = report.minutesSince == null ? '' : ` · ${report.minutesSince} min ago`;
  if (report.error) {
    return { label: 'Failed', detail: `${report.error}${ago}`, tone: 'error' };
  }
  if (report.stale) {
    return { label: 'Late', detail: `Last run ${compared}${ago}. Expected every 15 minutes.`, tone: 'error' };
  }
  if (report.notChecked) {
    return { label: 'Not checked', detail: `GREEN, but ${compared}${ago}. Nothing was compared.`, tone: 'warning' };
  }
  const tone: StatusTone = report.health === 'GREEN' ? 'success' : report.health === 'YELLOW' ? 'warning' : 'error';
  return { label: report.health, detail: `${compared}${ago}`, tone };
}

/** Plain words for the finding types an operator sees most; the raw type is shown beside it. */
const TITLES: Record<string, string> = {
  stuck_pending_withdrawal: 'Withdrawal stuck pending',
  stale_pending_withdrawal: 'Withdrawal pending too long',
  payout_pending_too_long: 'Payout pending in Stripe too long',
  payout_id_never_recorded: 'Paid out in Stripe, not recorded',
  orphan_stripe_payout: 'Stripe payout with no wallet record',
  orphan_ledger_withdrawal: 'Wallet withdrawal Stripe never saw',
  completed_withdrawal_without_payout: 'Withdrawal marked paid with no payout',
  withdrawal_missing_transfer_id: 'Withdrawal with no Stripe transfer',
  status_mismatch: 'Wallet and Stripe disagree on status',
  amount_mismatch: 'Wallet and Stripe disagree on amount',
  balance_drift: "Wallet balance doesn't match its history",
  connect_account_balance_drift: "Helper's Stripe balance doesn't match",
  platform_balance_drift: "Platform Stripe balance doesn't match",
  stripe_account_unreadable: "Couldn't read a helper's Stripe account",
  release_fee_rate_mismatch: 'Release fee is not 8%',
  money_held_on_closed_job: 'Money still held on a finished job',
  refund_not_recorded: 'Card refund never recorded as finished',
  card_release_unconfirmed: "Card payout Stripe doesn't confirm",
  card_release_confirmed_from_stripe: 'Card payout confirmed by checking Stripe',
  bounty_location_not_geocoded: 'Bounty address has no map point',
  bounty_liquidity_no_candidates: 'No nearby helpers for a bounty',
};

export function findingTitle(type: string): string {
  return TITLES[type] ?? type.replace(/_/g, ' ');
}

function rpcError(error: { message?: string } | null): never | void {
  if (error) throw new Error(error.message || 'Request failed');
}

export async function fetchReconciliationStatus(): Promise<ReconciliationStatus> {
  const { data, error } = await supabase.rpc('admin_reconciliation_status');
  rpcError(error);
  return mapStatus((data ?? {}) as Record<string, any>);
}

export async function listReconciliationFindings(
  category: FindingCategory,
  state: 'open' | 'resolved',
  limit = 100
): Promise<ReconciliationFinding[]> {
  const { data, error } = await supabase.rpc('admin_list_reconciliation_findings', {
    p_category: category,
    p_state: state,
    p_limit: limit,
  });
  rpcError(error);
  return ((data ?? []) as Record<string, any>[]).map(mapFinding);
}

export async function acknowledgeFinding(id: string, note?: string): Promise<ReconciliationFinding> {
  const { data, error } = await supabase.rpc('admin_ack_reconciliation_finding', { p_id: id, p_note: note ?? null });
  rpcError(error);
  return mapFinding((data ?? {}) as Record<string, any>);
}

export async function resolveFinding(id: string, note: string): Promise<ReconciliationFinding> {
  const { data, error } = await supabase.rpc('admin_resolve_reconciliation_finding', { p_id: id, p_note: note });
  rpcError(error);
  return mapFinding((data ?? {}) as Record<string, any>);
}
