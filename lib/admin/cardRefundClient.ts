// Returning a user's unspent added money to the card that paid it. The server
// (wallet function, admin routes) checks the admin, enforces the limits and
// writes the audit row; this only asks and reports what happened.
import { config } from '../config';
import { FINANCIAL_API_BASE_URL } from '../config/api';
import { supabase } from '../supabase';

const TIMEOUT_MS = 30000;

export interface CardRefundResult {
  refundedAmount: number;
  pendingAmount: number;
  failedAmount: number;
  supportAmount: number;
}

const usd = (n: number) => `$${n.toFixed(2)}`;
const num = (v: unknown) => Number(v) || 0;

async function call(path: string, init: { method: string; body?: string }, unreachable: string) {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Your session has expired. Sign in again.');

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${FINANCIAL_API_BASE_URL}/wallet/admin/${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(config.supabase.anonKey ? { apikey: config.supabase.anonKey } : {}),
      },
      signal: abort.signal,
    });
  } catch {
    throw new Error(unreachable);
  } finally {
    clearTimeout(timer);
  }
  const body = (await response.json().catch(() => null)) as Record<string, any> | null;
  if (!response.ok) {
    throw new Error(typeof body?.error === 'string' ? body.error : `The request failed (${response.status}).`);
  }
  if (!body) throw new Error(unreachable);
  return body;
}

/** Unspent added money that can go back to this user's card, in dollars. */
export async function fetchRefundableToCard(userId: string): Promise<number> {
  const body = await call(
    `refundable?userId=${encodeURIComponent(userId)}`,
    { method: 'GET' },
    "Couldn't reach the server."
  );
  if (typeof body.refundableToCard !== 'number') throw new Error("Couldn't read this user's wallet.");
  return body.refundableToCard;
}

/**
 * Sends `amount` back. Always the amount the admin was shown: a repeat of the
 * same request is more than what is left, so the server refuses it.
 */
export async function returnToCard(userId: string, amount: number, reason: string): Promise<CardRefundResult> {
  const body = await call(
    'refund-to-card',
    { method: 'POST', body: JSON.stringify({ userId, amount, reason }) },
    "We couldn't confirm the result. Check this user's transactions before trying again."
  );
  return {
    refundedAmount: num(body.refundedAmount),
    pendingAmount: num(body.pendingAmount),
    failedAmount: num(body.failedAmount),
    supportAmount: num(body.supportAmount),
  };
}

/** What happened, in words for the admin. */
export function describeCardRefund(r: CardRefundResult): { tone: 'success' | 'warning'; title: string; message: string } {
  const parts: string[] = [];
  if (r.refundedAmount > 0) {
    parts.push(`${usd(r.refundedAmount)} is on its way to their card. It usually shows up in 5–10 business days.`);
  }
  if (r.pendingAmount > 0) {
    parts.push(`${usd(r.pendingAmount)} is waiting for Stripe to confirm. Don't send it again.`);
  }
  if (r.failedAmount > 0) {
    parts.push(`Stripe refused ${usd(r.failedAmount)}, so it is still in their wallet.`);
  }
  if (r.supportAmount > 0) {
    parts.push(
      `${usd(r.supportAmount)} is from payments older than 180 days, or not from a card, and is still in their wallet. It has to be handled by hand.`
    );
  }
  const clean = r.refundedAmount > 0 && !r.pendingAmount && !r.failedAmount && !r.supportAmount;
  return {
    tone: clean ? 'success' : 'warning',
    title: r.refundedAmount > 0 ? 'Money returned to card' : r.pendingAmount > 0 ? 'Waiting for Stripe' : 'Nothing was returned',
    message: parts.join(' ') || 'Nothing was returned.',
  };
}
