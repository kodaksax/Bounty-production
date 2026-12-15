// Money-in gate for suspended and banned accounts (overnight audit, 2026-12-13).
//
// The edge functions that start a charge (payments, apple-pay) run with the
// service role, so the RLS and assert_account_active() checks that stop a
// suspended user everywhere else never run for them. Until this gate, a
// suspended account with a still-valid access token could keep creating
// PaymentIntents and SetupIntents: every one reaches Stripe, and every Radar
// block counts against Bounty's own account.
//
// Seen in production (Stripe, live): 57 wallet top-up attempts from
// 2026-12-01 to 2026-12-11, 36 of them declined by Radar as "fraudulent".
// One 7765-ring account alone made 21 attempts (19 "fraudulent") between
// 2026-12-05 and 2026-12-11. The payment velocity rule
// (record_payment_failure) suspends an account like that, but it does not
// end its sessions, and until this gate nothing on the server read the
// suspension before the next charge attempt.
//
// Same rule as accept-bounty-request (blockedAccountCode there): suspended
// and banned are refused, anything else is allowed. When the status cannot
// be read, nothing has been charged yet, so the gate fails closed with a
// retryable 503.
//
// Deliberately NOT applied to reading or removing saved payment methods, so
// a suspended user can still see and delete their own cards.
//
// Pure module (no Deno APIs) so Jest can pin it.

export type BlockedAccountCode = 'account_suspended' | 'account_banned';

export function blockedAccountCode(
  status: string | null | undefined
): BlockedAccountCode | null {
  if (status === 'suspended') return 'account_suspended';
  if (status === 'banned') return 'account_banned';
  return null;
}

/** Reads profiles.account_status for a user. Throws when it cannot be read. */
export type AccountStatusReader = (userId: string) => Promise<string | null>;

export type MoneyInGateResult =
  | { ok: true }
  | {
      ok: false;
      status: 403 | 503;
      code: BlockedAccountCode | 'account_status_unavailable';
      error: string;
      retryable: boolean;
    };

export const ACCOUNT_UNDER_REVIEW_MESSAGE =
  'Payments are unavailable while your account is under review. Contact support for details.';

export const ACCOUNT_STATUS_UNAVAILABLE_MESSAGE =
  'We could not confirm your account right now. Nothing was charged. Please try again shortly.';

export async function checkMoneyInAllowed(
  readStatus: AccountStatusReader,
  userId: string
): Promise<MoneyInGateResult> {
  let status: string | null;
  try {
    status = await readStatus(userId);
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'account_status_unavailable',
      error: ACCOUNT_STATUS_UNAVAILABLE_MESSAGE,
      retryable: true,
    };
  }
  const blocked = blockedAccountCode(status);
  if (blocked) {
    return {
      ok: false,
      status: 403,
      code: blocked,
      error: ACCOUNT_UNDER_REVIEW_MESSAGE,
      retryable: false,
    };
  }
  return { ok: true };
}

/**
 * The payments routes that can start a charge or store a way to pay.
 * GET /methods and DELETE /methods/:id stay open on purpose.
 */
export const PAYMENTS_MONEY_IN_ROUTES: ReadonlyArray<{ method: string; path: string }> = [
  { method: 'POST', path: '/create-payment-intent' },
  { method: 'POST', path: '/create-setup-intent' },
  { method: 'POST', path: '/create-financial-connections-session' },
  { method: 'POST', path: '/financial-connections-complete' },
  { method: 'POST', path: '/methods' },
  { method: 'POST', path: '/confirm' },
];

export function isPaymentsMoneyInRoute(method: string, subPath: string): boolean {
  return PAYMENTS_MONEY_IN_ROUTES.some((r) => r.method === method && r.path === subPath);
}
