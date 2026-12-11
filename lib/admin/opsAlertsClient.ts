// Open operator alerts (job health, edge auth/5xx) and the two things a person
// does with them. Backed by public.ops_alerts and admin_ack_ops_alert() /
// admin_resolve_ops_alert() from
// supabase/migrations/20261021230000_admin_alert_routing.sql.
//
// Reminders go out every 24h only while the condition is still failing.
// Acknowledging silences them for 24h; resolving closes the alert, and if the
// cause is still there the next 5-minute check opens a new one. Since
// 20261208042910 (OBS-01) an alert that stays healthy for 24h closes itself
// and reopens if the condition comes back within 7 days. Alerts that were
// open before that migration (autoResolve = false) still need a person.
import { supabase } from '../supabase';

export interface OpsAlert {
  id: string;
  alertKey: string;
  severity: string;
  summary: string;
  openedAt: string;
  lastSeenAt: string;
  /** Set while the condition is healthy again but nobody has resolved it. */
  clearedAt: string | null;
  acknowledgedAt: string | null;
  occurrences: number;
  /** false only for alerts open before 20261208042910: a person resolves those. */
  autoResolve: boolean;
  /** Times it came back after closing itself. */
  reopenCount: number;
  /** `detail.cause.kind` for edge-auth-or-5xx: auth | 5xx | transport | mixed. */
  causeKind: string | null;
}

function toOpsAlert(row: Record<string, any>): OpsAlert {
  const cause = row.detail?.cause;
  return {
    id: row.id,
    alertKey: row.alert_key,
    severity: row.severity ?? 'critical',
    summary: row.summary ?? '',
    openedAt: row.opened_at,
    lastSeenAt: row.last_seen_at,
    clearedAt: row.cleared_at ?? null,
    acknowledgedAt: row.acknowledged_at ?? null,
    occurrences: typeof row.occurrences === 'number' ? row.occurrences : 1,
    autoResolve: row.auto_resolve === true,
    reopenCount: typeof row.reopen_count === 'number' ? row.reopen_count : 0,
    causeKind: typeof cause?.kind === 'string' ? cause.kind : null,
  };
}

export async function fetchOpenOpsAlerts(): Promise<OpsAlert[]> {
  const { data, error } = await supabase
    .from('ops_alerts')
    .select('*')
    .is('resolved_at', null)
    .order('opened_at', { ascending: false })
    .limit(50);
  if (error) throw new Error(error.message);
  return (data ?? []).map(toOpsAlert);
}

/**
 * How many alerts are open right now (not resolved). Throws on any failure so a
 * caller can say "couldn't check" instead of showing 0.
 */
export async function countOpenOpsAlerts(): Promise<number> {
  const { count, error } = await supabase
    .from('ops_alerts')
    .select('id', { count: 'exact', head: true })
    .is('resolved_at', null);
  if (error) throw new Error(error.message);
  if (typeof count !== 'number') throw new Error('No count returned');
  return count;
}

export async function acknowledgeOpsAlert(id: string): Promise<void> {
  const { error } = await supabase.rpc('admin_ack_ops_alert', { p_alert_id: id });
  if (error) throw new Error(error.message);
}

export async function resolveOpsAlert(id: string, note: string): Promise<void> {
  const { error } = await supabase.rpc('admin_resolve_ops_alert', { p_alert_id: id, p_note: note });
  if (error) throw new Error(error.message);
}
