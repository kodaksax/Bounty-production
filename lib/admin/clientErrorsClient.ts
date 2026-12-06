// lib/admin/clientErrorsClient.ts — App error triage data client
//
// Reads the grouped view of handled client errors that lib/services/monitoring.ts
// reportError() writes to client_logs (metadata.schema = 'app_error_v1'). The
// admin_client_error_* RPCs re-check is_admin() server-side, so this is a
// convenience layer, not the authorization boundary.
//
// Rows are already redacted on the device; nothing here re-identifies a user.
// Affected users are a count, never a list.
import { supabase } from '../supabase';

export type ClientErrorPriority = 'P0' | 'P1' | 'P2' | 'P3';
export type ClientErrorTriageStatus = 'open' | 'investigating' | 'resolved' | 'ignored';

export interface ClientErrorGroup {
  fingerprint: string;
  code: string;
  category: string;
  priority: ClientErrorPriority;
  severity: string;
  workflow: string | null;
  operation: string | null;
  outcome: string;
  occurrences: number;
  occurrences24h: number;
  affectedUsers: number;
  firstSeen: string;
  lastSeen: string;
  lastCorrelationId: string | null;
  lastScreen: string | null;
  lastPlatform: string | null;
  lastDiagnostic: string | null;
  triageStatus: ClientErrorTriageStatus;
  triageNote: string | null;
  /** Marked resolved, then happened again. */
  regressed: boolean;
}

export interface ClientErrorTrendPoint {
  day: string;
  priority: ClientErrorPriority;
  occurrences: number;
  affectedUsers: number;
}

const PRIORITIES: readonly ClientErrorPriority[] = ['P0', 'P1', 'P2', 'P3'];
const STATUSES: readonly ClientErrorTriageStatus[] = ['open', 'investigating', 'resolved', 'ignored'];

function toNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Unknown priority reads as P3, never as P0: a bad row must not page anyone. */
export function normalizePriority(value: unknown): ClientErrorPriority {
  return (PRIORITIES as readonly string[]).includes(value as string) ? (value as ClientErrorPriority) : 'P3';
}

export function normalizeTriageStatus(value: unknown): ClientErrorTriageStatus {
  return (STATUSES as readonly string[]).includes(value as string)
    ? (value as ClientErrorTriageStatus)
    : 'open';
}

export function mapClientErrorGroup(row: Record<string, unknown>): ClientErrorGroup {
  return {
    fingerprint: String(row.fingerprint ?? ''),
    code: String(row.code ?? 'unknown'),
    category: String(row.category ?? 'unknown'),
    priority: normalizePriority(row.priority),
    severity: String(row.severity ?? ''),
    workflow: str(row.workflow),
    operation: str(row.operation),
    outcome: String(row.outcome ?? 'failed'),
    occurrences: toNumber(row.occurrences),
    occurrences24h: toNumber(row.occurrences_24h),
    affectedUsers: toNumber(row.affected_users),
    firstSeen: String(row.first_seen ?? ''),
    lastSeen: String(row.last_seen ?? ''),
    lastCorrelationId: str(row.last_correlation_id),
    lastScreen: str(row.last_screen),
    lastPlatform: str(row.last_platform),
    lastDiagnostic: str(row.last_diagnostic),
    triageStatus: normalizeTriageStatus(row.triage_status),
    triageNote: str(row.triage_note),
    regressed: row.regressed === true,
  };
}

/** Open, investigating or regressed: still somebody's problem. */
export function isActive(group: Pick<ClientErrorGroup, 'triageStatus' | 'regressed'>): boolean {
  return group.regressed || group.triageStatus === 'open' || group.triageStatus === 'investigating';
}

function unwrap<T>(result: { data: T | null; error: { message?: string } | null }, what: string): T {
  if (result.error) {
    throw new Error(`${what}: ${result.error.message ?? 'request failed'}`);
  }
  return (result.data ?? ([] as unknown)) as T;
}

export const clientErrorsClient = {
  async fetchSummary(hours = 168): Promise<ClientErrorGroup[]> {
    const rows = unwrap(
      await supabase.rpc('admin_client_error_summary', { p_hours: hours }),
      'admin_client_error_summary'
    ) as Record<string, unknown>[];
    return rows.map(mapClientErrorGroup);
  },

  async fetchTrend(days = 14): Promise<ClientErrorTrendPoint[]> {
    const rows = unwrap(
      await supabase.rpc('admin_client_error_trend', { p_days: days }),
      'admin_client_error_trend'
    ) as Record<string, unknown>[];
    return rows.map((row) => ({
      day: String(row.day ?? ''),
      priority: normalizePriority(row.priority),
      occurrences: toNumber(row.occurrences),
      affectedUsers: toNumber(row.affected_users),
    }));
  },

  async setTriage(fingerprint: string, status: ClientErrorTriageStatus, note?: string | null): Promise<void> {
    unwrap(
      await supabase.rpc('admin_set_client_error_triage', {
        p_fingerprint: fingerprint,
        p_status: status,
        p_note: note ?? null,
      }),
      'admin_set_client_error_triage'
    );
  },
};
