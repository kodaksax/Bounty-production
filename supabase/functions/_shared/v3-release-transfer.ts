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
// Pure module (no Deno APIs) so jest can exercise it.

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
