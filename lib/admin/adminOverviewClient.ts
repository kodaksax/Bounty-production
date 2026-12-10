// lib/admin/adminOverviewClient.ts — Dashboard and Command Center numbers.
//
// Every headline number comes from two server-side RPCs:
//   admin_overview(p_from, p_to, p_class)          tiles + attention band
//   admin_completion_funnel(p_from, p_to, p_class) verified-completion funnel
// (supabase/migrations/20261208025854_admin_overview.sql). Both are
// SECURITY DEFINER and gated by admin_assert_role(); this file only shapes
// what they return.
//
// Rules this file enforces for the screens:
//  - A number whose source could not be read is `null`, never 0. The tile
//    says "Couldn't check <source>" (UX-06).
//  - Windows are UTC. "Today" starts at 00:00 UTC, not device midnight
//    (DATA-12), and every window can be printed as a UTC range.
//  - External is the headline class; internal is a muted second number
//    (DATA-03). Unknown (poster account deleted) is never folded into either.
import { supabase } from '../supabase';

export type AdminMetricClass = 'external' | 'internal' | 'unknown' | 'all';

export interface AdminClassedMetric {
  value: number;
  external: number;
  internal: number;
  unknown: number;
}

export interface AdminPlainMetric {
  value: number;
}

export interface AdminHeldMetric extends AdminClassedMetric {
  /** Wallet (v1) escrow not yet released or refunded. */
  v1: number;
  /** Stripe (v2) captured or authorized, no refund or transfer recorded. */
  v2: number;
  /** Stripe v3 funding in a held state. */
  v3: number;
  bounties: number;
}

export interface AdminSourceStatus {
  ok: boolean;
  error?: string;
}

export interface AdminOverview {
  generatedAt: string;
  window: { from: string; to: string };
  class: AdminMetricClass;
  sources: Record<string, AdminSourceStatus>;
  metrics: Record<string, AdminClassedMetric | AdminPlainMetric | AdminHeldMetric>;
}

export const FUNNEL_STAGES = [
  'published',
  'removed',
  'legit',
  'got_offer',
  'hired',
  'submitted',
  'approved',
  'paid',
] as const;
export type AdminFunnelStage = (typeof FUNNEL_STAGES)[number];

export interface AdminFunnel {
  generatedAt: string;
  window: { from: string; to: string };
  class: AdminMetricClass;
  stages: Record<AdminFunnelStage, AdminClassedMetric>;
}

// ─── Sources ──────────────────────────────────────────────────────────────

/** Which source each metric is read from (mirrors admin_overview()). */
export const METRIC_SOURCE: Record<string, string> = {
  published: 'bounties',
  removed_by_moderation: 'bounties',
  open_now: 'bounties',
  in_progress_now: 'bounties',
  offers: 'offers',
  offers_waiting: 'offers',
  offers_unopened_24h: 'offers',
  hires: 'completions',
  verified_completions: 'completions',
  completed_not_verified: 'completions',
  new_posters: 'people',
  new_helpers: 'people',
  held: 'held_money',
  gmv_marked_completed: 'gmv',
  gmv_stripe_confirmed: 'gmv',
  unconfirmed_completions: 'gmv',
  open_disputes: 'disputes',
  pending_reports: 'reports',
  moderation_queue: 'moderation_queue',
  moderation_alerts: 'moderation_alerts',
  ops_alerts: 'ops_alerts',
  ops_alerts_failing: 'ops_alerts',
  ops_alerts_cleared: 'ops_alerts',
  id_reviews: 'id_reviews',
  support_cases: 'support_cases',
  review_queue: 'review_queue',
  reconciliation_findings: 'reconciliation',
  reconciliation_critical: 'reconciliation',
  reconciliation_open_total: 'reconciliation',
  listing_findings: 'reconciliation',
  pending_withdrawals: 'withdrawals',
  suspicious_listings: 'suspicious',
  suspicious_offers: 'suspicious',
  payment_failures: 'payment_failures',
  payout_failures: 'payout_failures',
  failed_withdrawals: 'failed_withdrawals',
  webhook_failures: 'webhooks',
  webhook_backlog: 'webhooks',
};

/** Plain words for each source, as used in "Couldn't check <source>". */
export const SOURCE_LABEL: Record<string, string> = {
  bounties: 'bounties',
  offers: 'offers',
  completions: 'completions',
  people: 'new posters and helpers',
  held_money: 'money held',
  gmv: 'completed value',
  disputes: 'disputes',
  reports: 'reports',
  moderation_queue: 'the moderation queue',
  moderation_alerts: 'moderation alerts',
  ops_alerts: 'ops alerts',
  id_reviews: 'ID reviews',
  support_cases: 'support cases',
  review_queue: 'the review queue',
  reconciliation: 'reconciliation findings',
  withdrawals: 'withdrawals',
  suspicious: 'suspicious activity',
  payment_failures: 'Stripe payment failures',
  payout_failures: 'payout failures',
  failed_withdrawals: 'failed withdrawals',
  webhooks: 'Stripe webhooks',
  funnel: 'the completion funnel',
};

export function sourceLabel(source: string): string {
  return SOURCE_LABEL[source] ?? source.replace(/_/g, ' ');
}

/** The source label to show when `metric` could not be read; undefined if it was. */
export function unavailableLabel(overview: AdminOverview | null, metric: string): string | undefined {
  if (!overview) return undefined;
  const source = METRIC_SOURCE[metric] ?? metric;
  const status = overview.sources[source];
  if (status && status.ok && overview.metrics[metric]) return undefined;
  return sourceLabel(source);
}

/** The headline value, or null when its source failed or did not report it. */
export function metricValue(overview: AdminOverview | null, metric: string): number | null {
  if (!overview) return null;
  if (unavailableLabel(overview, metric)) return null;
  const m = overview.metrics[metric];
  return m ? toNumber(m.value) : null;
}

/** The internal-class number for a classed metric, or null. */
export function internalValue(overview: AdminOverview | null, metric: string): number | null {
  if (!overview || unavailableLabel(overview, metric)) return null;
  const m = overview.metrics[metric] as Partial<AdminClassedMetric> | undefined;
  return m && typeof m.internal === 'number' ? m.internal : null;
}

/** Muted second line for a classed tile: "internal 12" (+ deleted accounts when non-zero). */
export function classSecondary(
  overview: AdminOverview | null,
  metric: string,
  format: (n: number) => string = (n) => n.toLocaleString()
): string | undefined {
  if (!overview || unavailableLabel(overview, metric)) return undefined;
  const m = overview.metrics[metric] as Partial<AdminClassedMetric> | undefined;
  if (!m || typeof m.internal !== 'number') return undefined;
  const parts = [`internal ${format(m.internal)}`];
  if (typeof m.unknown === 'number' && m.unknown > 0) parts.push(`deleted accts ${format(m.unknown)}`);
  return parts.join(' · ');
}

// ─── Attention band ───────────────────────────────────────────────────────

export type AttentionTone = 'error' | 'warning';

export interface AttentionSpec {
  id: string;
  metric: string;
  singular: string;
  plural: string;
  tone: AttentionTone;
  /** true = a failure counted in the window; false = an unresolved queue now. */
  windowed: boolean;
  route: string;
}

export interface AttentionItem extends AttentionSpec {
  count: number;
}

/**
 * Everything the band checks, in priority order. Queues are "unresolved now";
 * failures are "in the selected window". Routes are filled in by the screen.
 */
export const ATTENTION_SPECS: Omit<AttentionSpec, 'route'>[] = [
  { id: 'disputes', metric: 'open_disputes', singular: 'open dispute', plural: 'open disputes', tone: 'error', windowed: false },
  // Money findings nobody has acknowledged (FIN-09); listing problems are separate and not money.
  { id: 'reconciliation', metric: 'reconciliation_findings', singular: 'money finding nobody has picked up', plural: 'money findings nobody has picked up', tone: 'error', windowed: false },
  { id: 'ops-alerts', metric: 'ops_alerts_failing', singular: 'failing ops alert', plural: 'failing ops alerts', tone: 'error', windowed: false },
  { id: 'moderation-alerts', metric: 'moderation_alerts', singular: 'moderation alert', plural: 'moderation alerts', tone: 'error', windowed: false },
  { id: 'payment-failures', metric: 'payment_failures', singular: 'Stripe payment failure', plural: 'Stripe payment failures', tone: 'error', windowed: true },
  { id: 'payout-failures', metric: 'payout_failures', singular: 'payout failure', plural: 'payout failures', tone: 'error', windowed: true },
  { id: 'failed-withdrawals', metric: 'failed_withdrawals', singular: 'failed withdrawal', plural: 'failed withdrawals', tone: 'error', windowed: true },
  { id: 'webhook-failures', metric: 'webhook_failures', singular: 'failed Stripe webhook', plural: 'failed Stripe webhooks', tone: 'error', windowed: true },
  { id: 'listing-findings', metric: 'listing_findings', singular: 'listing problem (no map point or no nearby helpers)', plural: 'listing problems (no map point or no nearby helpers)', tone: 'warning', windowed: false },
  { id: 'review-queue', metric: 'review_queue', singular: 'job in the review queue', plural: 'jobs in the review queue', tone: 'warning', windowed: false },
  { id: 'moderation-queue', metric: 'moderation_queue', singular: 'listing to review', plural: 'listings to review', tone: 'warning', windowed: false },
  { id: 'reports', metric: 'pending_reports', singular: 'pending report', plural: 'pending reports', tone: 'warning', windowed: false },
  { id: 'id-reviews', metric: 'id_reviews', singular: 'ID to review', plural: 'IDs to review', tone: 'warning', windowed: false },
  { id: 'support-cases', metric: 'support_cases', singular: 'open support case', plural: 'open support cases', tone: 'warning', windowed: false },
  { id: 'withdrawals', metric: 'pending_withdrawals', singular: 'pending withdrawal', plural: 'pending withdrawals', tone: 'warning', windowed: false },
];

export interface AttentionBand {
  /** Sources with something waiting, highest priority first. */
  items: AttentionItem[];
  /** Sources that could not be read, as plain labels. */
  failed: { source: string; label: string; error?: string }[];
  /** Every source the band checked, as plain labels (for the empty state). */
  checked: string[];
}

export function buildAttentionBand(
  overview: AdminOverview | null,
  routes: Record<string, string>
): AttentionBand {
  const items: AttentionItem[] = [];
  const failed: AttentionBand['failed'] = [];
  const checked: string[] = [];
  const seenFailed = new Set<string>();

  for (const spec of ATTENTION_SPECS) {
    const source = METRIC_SOURCE[spec.metric];
    checked.push(sourceLabel(source));
    const count = metricValue(overview, spec.metric);
    if (count == null) {
      if (!seenFailed.has(source)) {
        seenFailed.add(source);
        failed.push({ source, label: sourceLabel(source), error: overview?.sources[source]?.error });
      }
      continue;
    }
    if (count > 0) items.push({ ...spec, route: routes[spec.id] ?? '', count });
  }
  return { items, failed, checked: Array.from(new Set(checked)) };
}

// ─── Windows (UTC) ────────────────────────────────────────────────────────

export const OVERVIEW_WINDOWS = [
  { id: 'today', label: 'Today' },
  { id: '7d', label: '7 days' },
  { id: '30d', label: '30 days' },
  { id: 'ytd', label: 'This year' },
] as const;
export type OverviewWindowId = (typeof OVERVIEW_WINDOWS)[number]['id'];

/** [from, to) for a window, in UTC. */
export function resolveWindow(id: OverviewWindowId, now: Date = new Date()): { from: Date; to: Date } {
  const to = new Date(now.getTime());
  switch (id) {
    case 'today':
      return { from: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())), to };
    case '7d':
      return { from: new Date(now.getTime() - 7 * 86_400_000), to };
    case 'ytd':
      return { from: new Date(Date.UTC(now.getUTCFullYear(), 0, 1)), to };
    case '30d':
    default:
      return { from: new Date(now.getTime() - 30 * 86_400_000), to };
  }
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number) => String(n).padStart(2, '0');

/** "8 Dec 14:05 UTC" — formatted by hand so it never depends on device time zone support. */
export function formatUtc(value: Date | string): string {
  const d = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/** "1 Dec 00:00 – 8 Dec 14:05 UTC" */
export function formatUtcRange(from: Date | string, to: Date | string): string {
  return `${formatUtc(from).replace(' UTC', '')} – ${formatUtc(to)}`;
}

// ─── Mapping ──────────────────────────────────────────────────────────────

function toNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function mapClassed(raw: any): AdminClassedMetric {
  return {
    value: toNumber(raw?.value),
    external: toNumber(raw?.external),
    internal: toNumber(raw?.internal),
    unknown: toNumber(raw?.unknown),
  };
}

export function mapOverview(raw: any): AdminOverview {
  const sources: Record<string, AdminSourceStatus> = {};
  for (const [key, status] of Object.entries((raw?.sources ?? {}) as Record<string, any>)) {
    sources[key] = { ok: status?.ok === true, error: status?.error ?? undefined };
  }
  const metrics: AdminOverview['metrics'] = {};
  for (const [key, m] of Object.entries((raw?.metrics ?? {}) as Record<string, any>)) {
    if (m == null || typeof m !== 'object') continue;
    if ('external' in m) {
      metrics[key] =
        key === 'held'
          ? {
              ...mapClassed(m),
              v1: toNumber(m.v1),
              v2: toNumber(m.v2),
              v3: toNumber(m.v3),
              bounties: toNumber(m.bounties),
            }
          : mapClassed(m);
    } else {
      metrics[key] = { value: toNumber(m.value) };
    }
  }
  return {
    generatedAt: raw?.generated_at ?? new Date().toISOString(),
    window: { from: raw?.window?.from ?? '', to: raw?.window?.to ?? '' },
    class: (raw?.class ?? 'external') as AdminMetricClass,
    sources,
    metrics,
  };
}

export function mapFunnel(raw: any): AdminFunnel {
  const stages = {} as Record<AdminFunnelStage, AdminClassedMetric>;
  for (const stage of FUNNEL_STAGES) stages[stage] = mapClassed(raw?.stages?.[stage]);
  return {
    generatedAt: raw?.generated_at ?? new Date().toISOString(),
    window: { from: raw?.window?.from ?? '', to: raw?.window?.to ?? '' },
    class: (raw?.class ?? 'external') as AdminMetricClass,
    stages,
  };
}

/** Verified completions as a share of legit (published minus removed). */
export function verifiedCompletionRate(funnel: AdminFunnel | null): number | null {
  if (!funnel) return null;
  const legit = funnel.stages.legit.value;
  return legit > 0 ? funnel.stages.paid.value / legit : null;
}

// ─── Client ───────────────────────────────────────────────────────────────

export interface OverviewParams {
  from: Date;
  to: Date;
  cls?: AdminMetricClass;
}

export const adminOverviewClient = {
  async fetchOverview({ from, to, cls = 'external' }: OverviewParams): Promise<AdminOverview> {
    const { data, error } = await supabase.rpc('admin_overview', {
      p_from: from.toISOString(),
      p_to: to.toISOString(),
      p_class: cls,
    });
    if (error) throw new Error(error.message ?? 'admin_overview failed');
    return mapOverview(data);
  },

  async fetchFunnel({ from, to, cls = 'external' }: OverviewParams): Promise<AdminFunnel> {
    const { data, error } = await supabase.rpc('admin_completion_funnel', {
      p_from: from.toISOString(),
      p_to: to.toISOString(),
      p_class: cls,
    });
    if (error) throw new Error(error.message ?? 'admin_completion_funnel failed');
    return mapFunnel(data);
  },
};
