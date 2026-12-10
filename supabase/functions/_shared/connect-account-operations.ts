import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2';

export class AccountOperationBlockedError extends Error {
  readonly code = 'account_operation_blocked';
}

/**
 * The stored connected account no longer exists in Stripe (for example support
 * deleted it from the Dashboard). The hunter can recover by replacing the
 * account, so this must not surface as a platform outage.
 */
export class ConnectedAccountGoneError extends Error {
  readonly code = 'connect_account_missing';
}

type AccountOperationKind = 'account_creation' | 'native_payout' | 'legacy_withdrawal' |
  'legacy_instant' | 'withdrawal_retry' | 'admin_retry' | 'bounty_release_v2' |
  'bounty_release_v3' | 'admin_reversal';

export async function withdrawalAccountMatches(
  db: SupabaseClient,
  userId: string,
  recordedAccountId: string | null | undefined,
  activeAccountId: string
): Promise<boolean> {
  if (recordedAccountId) return recordedAccountId === activeAccountId;
  const { data, error } = await db.from('connect_account_replacements')
    .select('id').eq('user_id', userId).eq('state', 'completed').limit(1).maybeSingle();
  if (error) throw new AccountOperationBlockedError('Could not verify historical payout identity. Contact support before retrying.');
  return !data;
}

/**
 * Durable reservation, not a lease: a crashed or uncertain financial request
 * must be reconciled before this account can be replaced or used again.
 */
export async function reserveAccountOperation(
  db: SupabaseClient,
  userId: string,
  accountId: string | null,
  kind: AccountOperationKind,
  operationKey: string
): Promise<string> {
  const { data, error } = await db.rpc('reserve_connect_account_operation', {
    p_user_id: userId,
    p_account_id: accountId,
    p_kind: kind,
    p_operation_key: operationKey,
  });
  if (error || typeof data !== 'string') {
    throw new AccountOperationBlockedError(
      'Payout account is busy, has changed, or requires reconciliation. Refresh and retry; if this persists, contact support.'
    );
  }
  return data;
}

export async function finishAccountOperation(db: SupabaseClient, operationId: string): Promise<void> {
  const { error } = await db.rpc('finish_connect_account_operation', {
    p_operation_id: operationId,
  });
  if (error) throw new AccountOperationBlockedError('Could not confirm the account operation. Contact support before retrying.');
}

export function isDefinitiveStripeRejection(error: unknown): boolean {
  const type = (error as { type?: string } | null)?.type;
  return type === 'StripeInvalidRequestError' || type === 'StripePermissionError' ||
    type === 'StripeAuthenticationError' || type === 'StripeCardError';
}

/**
 * True when Stripe reports that the platform can no longer reach this specific
 * connected account because Stripe explicitly reports that the account does
 * not exist. Permission errors are ambiguous: application access may have
 * been revoked while the account still exists, so they must fail closed.
 */
export function isConnectedAccountGoneError(error: unknown, accountId: string): boolean {
  const e = error as { type?: string; message?: string; raw?: { message?: string } } | null;
  if (e?.type !== 'StripeInvalidRequestError') return false;
  const message = e?.message ?? e?.raw?.message ?? '';
  return message.includes(accountId) && /\bno such account\b/i.test(message);
}

/**
 * True when Stripe refuses access to this specific connected account. On its
 * own this is ambiguous (deleted account, or revoked application access to a
 * live one); callers must get a definite "No such account" before treating the
 * account as gone.
 */
export function isConnectedAccountAccessDeniedError(error: unknown, accountId: string): boolean {
  const e = error as { type?: string; message?: string; raw?: { message?: string } } | null;
  if (e?.type !== 'StripePermissionError') return false;
  const message = e?.message ?? e?.raw?.message ?? '';
  return message.includes(accountId) && /does not have access to account/i.test(message);
}

/**
 * True when a permission error names one connected account (acct_...) rather
 * than the platform key as a whole. A rejected platform key cannot reach any
 * account, so those errors never name one.
 */
export function isAccountScopedPermissionError(error: unknown): boolean {
  const e = error as { type?: string; message?: string; raw?: { message?: string } } | null;
  if (e?.type !== 'StripePermissionError') return false;
  const message = e?.message ?? e?.raw?.message ?? '';
  return /does not have access to account 'acct_[A-Za-z0-9]+'/i.test(message);
}

export function isDefinitiveDatabaseRejection(error: unknown): boolean {
  return ['23505', '23514', 'P0001', 'P0002'].includes(
    (error as { code?: string } | null)?.code ?? ''
  );
}

/** Checks every currency and nested balance component, including negatives. */
export function hasNonzeroStripeBalance(value: unknown): boolean {
  if (!value || typeof value !== 'object') return true;
  const visit = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(visit);
    if (!node || typeof node !== 'object') return false;
    return Object.entries(node).some(([key, component]) =>
      key === 'amount'
        ? typeof component !== 'number' || !Number.isFinite(component) || component !== 0
        : key === 'source_types'
          ? !component || typeof component !== 'object' ||
            Object.values(component).some(amount => typeof amount !== 'number' || amount !== 0)
          : visit(component)
    );
  };
  const balance = value as Record<string, unknown>;
  if (!Array.isArray(balance.available) || !Array.isArray(balance.pending)) return true;
  if ([...balance.available, ...balance.pending].some(bucket =>
    !bucket || typeof bucket !== 'object' || typeof bucket.amount !== 'number' ||
    !Number.isFinite(bucket.amount)
  )) return true;
  return visit(balance);
}
