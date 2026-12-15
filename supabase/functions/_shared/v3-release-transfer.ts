// v3 release: a bounty pays out through at most one Stripe Transfer.
//
// /bounty-payments/release keys its transfer as `v3_release_<bountyId>`, but
// Stripe only keeps an idempotency key for 24 hours. After that, a retry with
// the same key does not replay the first transfer. It creates a new one. So
// before sending, the release reads Stripe's transfer list for the bounty's
// transfer_group and decides from what is already there:
//   - nothing         → send the transfer;
//   - one, not reversed → record that one and do not send again;
//   - one, reversed (fully or partly) → refuse. A reversal is an admin
//     clawback or a Connect-side pull-back, and only support may decide what
//     happens next.
//
// It also decides which amounts to record and raises reconciliation findings
// for the cases only support can resolve.
//
// No Deno APIs (the finding writer takes the client as an argument) so jest
// can exercise all of it.

export interface TransferLike {
  id: string;
  amount?: number | null;
  reversed?: boolean | null;
  amount_reversed?: number | null;
  metadata?: Record<string, string | undefined> | null;
}

export type PriorV3ReleaseTransfer =
  | { kind: 'none' }
  | { kind: 'existing'; transfer: TransferLike }
  | { kind: 'reversed'; transfer: TransferLike };

/** Any reversal counts, including a partial one: the hunter keeps less than was sent. */
export function isTransferReversed(transfer: TransferLike): boolean {
  return transfer.reversed === true || Number(transfer.amount_reversed ?? 0) > 0;
}

/**
 * Picks this bounty's release transfer out of a transfer_group listing.
 * The metadata check matters: a transfer_group string is not proof of which
 * bounty or purpose a transfer was for.
 */
export function priorV3ReleaseTransfer(
  transfers: readonly TransferLike[] | null | undefined,
  bountyId: string
): PriorV3ReleaseTransfer {
  const mine = (transfers ?? []).filter(
    (t) => t?.metadata?.purpose === 'bounty_release_v3' && t?.metadata?.bounty_id === bountyId
  );
  if (mine.length === 0) return { kind: 'none' };
  // If any of them was reversed, refuse. Never adopt a sibling and carry on.
  const reversed = mine.find(isTransferReversed);
  if (reversed) return { kind: 'reversed', transfer: reversed };
  return { kind: 'existing', transfer: mine[0] };
}

export interface V3ReleaseAmounts {
  hunterCents: number;
  feeCents: number;
  /** True when the amounts come from a transfer Stripe already holds. */
  adopted: boolean;
}

/**
 * The split to record for this release. A newly sent transfer uses today's
 * computation. An adopted transfer uses what Stripe actually sent: the fee
 * rate may have changed since the first attempt, and the funding row, ledger
 * and response must describe the money that moved, not a recomputation.
 */
export function v3ReleaseAmounts(
  prior: PriorV3ReleaseTransfer,
  grossCents: number,
  computed: { hunterCents: number; feeCents: number }
): V3ReleaseAmounts {
  if (prior.kind === 'existing') {
    const sent = Number(prior.transfer.amount);
    if (Number.isInteger(sent) && sent > 0) {
      return { hunterCents: sent, feeCents: Math.max(0, grossCents - sent), adopted: true };
    }
  }
  return { hunterCents: computed.hunterCents, feeCents: computed.feeCents, adopted: false };
}

/**
 * reconciliation_findings rows the release raises for support. Both cases are
 * ones the poster cannot fix, so they must reach the admin console, not only
 * the response:
 *   - reversed: a release was refused because Stripe reversed this bounty's
 *     transfer. The poster was charged and the helper is unpaid until support
 *     acts (docs/runbooks/v3-release-reversed.md).
 *   - adopted: the release recorded a transfer Stripe already held instead of
 *     sending one. Only transfer.created confirms it; if Stripe has stopped
 *     retrying that event, support resends it from the Stripe dashboard.
 */
export type V3ReleaseFindingKind = 'reversed' | 'adopted';

export const V3_RELEASE_FINDING_TYPES: Record<V3ReleaseFindingKind, string> = {
  reversed: 'v3_release_reversed_retry_refused',
  adopted: 'v3_release_transfer_adopted',
};

export function v3ReleaseFinding(
  kind: V3ReleaseFindingKind,
  input: {
    bountyId: string;
    hunterId: string | null;
    transferId: string;
    amountCents?: number | null;
    amountReversedCents?: number | null;
    source: 'funding_row' | 'stripe_listing';
  }
): {
  finding_type: string;
  severity: 'warning' | 'critical';
  user_id: string | null;
  details: Record<string, unknown>;
} {
  return {
    finding_type: V3_RELEASE_FINDING_TYPES[kind],
    severity: kind === 'reversed' ? 'critical' : 'warning',
    user_id: input.hunterId,
    details: {
      bounty_id: input.bountyId,
      transfer_id: input.transferId,
      amount_cents: input.amountCents ?? null,
      amount_reversed_cents: input.amountReversedCents ?? null,
      source: input.source,
      next_step:
        kind === 'reversed'
          ? 'Poster was charged and the helper is unpaid. Follow docs/runbooks/v3-release-reversed.md.'
          : 'If the bounty is still release_pending after an hour, resend transfer.created for this transfer from the Stripe dashboard.',
    },
  };
}

/**
 * Writes the finding (reconciliation_findings: the admin console lists it and
 * the daily digest counts it). One open finding per bounty and kind, so a
 * poster who keeps retrying does not flood the queue. Best effort: a failure
 * is logged and resolves normally, because it must never change the release
 * response or block the refusal.
 */
export async function recordV3ReleaseFinding(
  // deno-lint-ignore no-explicit-any
  supabaseAdmin: any,
  kind: V3ReleaseFindingKind,
  input: Parameters<typeof v3ReleaseFinding>[1]
): Promise<'recorded' | 'already_open' | 'failed'> {
  const row = v3ReleaseFinding(kind, input);
  try {
    const { data: open, error: openErr } = await supabaseAdmin
      .from('reconciliation_findings')
      .select('id')
      .eq('finding_type', row.finding_type)
      .eq('details->>bounty_id', input.bountyId)
      .is('acknowledged_at', null)
      .limit(1);
    if (openErr) throw openErr;
    if (open?.length) return 'already_open';
    const { error: insertErr } = await supabaseAdmin.from('reconciliation_findings').insert(row);
    if (insertErr) throw insertErr;
    return 'recorded';
  } catch (err) {
    console.error('[v3-release] could not record finding', {
      kind,
      bountyId: input.bountyId,
      transferId: input.transferId,
      err,
    });
    return 'failed';
  }
}
