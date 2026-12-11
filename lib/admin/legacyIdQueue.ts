// lib/admin/legacyIdQueue.ts
//
// UX-01: the manual ID-review queue (/admin/verifications) is the legacy path;
// Stripe Identity replaced it. The dashboard's "needs attention" band shows how
// many people are still waiting in it.
//
// Rules this file exists to keep:
//  - A failed read is "couldn't check", never 0. A silent 0 reads as "queue
//    clear" while 12 people wait.
//  - Counts are external accounts only (internal/test accounts are reported
//    separately by the RPC and never folded in).

export interface LegacyIdQueueSummary {
  pendingExternal: number;
  pendingInternal: number;
  missingSelfieExternal: number;
  oldestSubmittedAtExternal: string | null;
}

export type LegacyIdQueueState =
  | { kind: 'loading' }
  | { kind: 'ok'; summary: LegacyIdQueueSummary }
  | { kind: 'error' };

export interface LegacyIdAttention {
  id: 'legacy-id-queue' | 'legacy-id-queue-error';
  count: number;
  /** Singular noun phrase; the dashboard pluralises it with the count. */
  label: string;
  /** When set, shown instead of "<count> <label>s waiting". */
  text?: string;
  tone: 'error' | 'warning';
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : Number(v) || 0);

/** Map the admin_legacy_id_queue_summary() jsonb to the client shape. */
export function parseLegacyIdQueueSummary(raw: unknown): LegacyIdQueueSummary {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    pendingExternal: num(r.pending_external),
    pendingInternal: num(r.pending_internal),
    missingSelfieExternal: num(r.missing_selfie_external),
    oldestSubmittedAtExternal:
      typeof r.oldest_submitted_at_external === 'string' ? r.oldest_submitted_at_external : null,
  };
}

/** The attention row for the legacy ID queue, or null when there is nothing to show. */
export function legacyIdAttention(state: LegacyIdQueueState): LegacyIdAttention | null {
  if (state.kind === 'loading') return null;
  if (state.kind === 'error') {
    return {
      id: 'legacy-id-queue-error',
      count: 0,
      label: 'legacy ID submission',
      text: "Couldn't check the legacy ID queue",
      tone: 'warning',
    };
  }
  if (state.summary.pendingExternal <= 0) return null;
  return {
    id: 'legacy-id-queue',
    count: state.summary.pendingExternal,
    label: 'legacy ID submission',
    tone: 'warning',
  };
}
