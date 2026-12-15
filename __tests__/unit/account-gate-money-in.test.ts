/**
 * Money-in gate (overnight audit, 2026-12-13): a suspended or banned account
 * may not start a charge or save a way to pay. The payments and apple-pay
 * edge functions run as the service role, so RLS never sees these requests;
 * the gate in _shared/account-gate.ts reads profiles.account_status itself.
 *
 * Pins the rule, the fail-closed behaviour, which payments routes are gated
 * (and that reading or removing a saved card is not), and, by source
 * contract, that both handlers run the gate after auth and before Stripe.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  ACCOUNT_STATUS_UNAVAILABLE_MESSAGE,
  ACCOUNT_UNDER_REVIEW_MESSAGE,
  PAYMENTS_MONEY_IN_ROUTES,
  blockedAccountCode,
  checkMoneyInAllowed,
  isPaymentsMoneyInRoute,
} from '../../supabase/functions/_shared/account-gate';
import { blockedAccountCode as acceptBlockedAccountCode } from '../../supabase/functions/accept-bounty-request/logic';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../', p), 'utf8');

describe('blockedAccountCode', () => {
  it('refuses suspended and banned, allows everything else', () => {
    expect(blockedAccountCode('suspended')).toBe('account_suspended');
    expect(blockedAccountCode('banned')).toBe('account_banned');
    expect(blockedAccountCode('active')).toBeNull();
    expect(blockedAccountCode(null)).toBeNull();
    expect(blockedAccountCode(undefined)).toBeNull();
  });

  it('matches the rule accept-bounty-request already applies at hire', () => {
    for (const s of ['suspended', 'banned', 'active', null]) {
      expect(blockedAccountCode(s)).toBe(acceptBlockedAccountCode(s));
    }
  });
});

describe('checkMoneyInAllowed', () => {
  it('allows an active account', async () => {
    await expect(checkMoneyInAllowed(async () => 'active', 'u1')).resolves.toEqual({ ok: true });
  });

  it('allows a missing profile row the same way the hire gate does', async () => {
    await expect(checkMoneyInAllowed(async () => null, 'u1')).resolves.toEqual({ ok: true });
  });

  it('refuses a suspended account with 403 and a stable code', async () => {
    const res = await checkMoneyInAllowed(async () => 'suspended', 'u1');
    expect(res).toEqual({
      ok: false,
      status: 403,
      code: 'account_suspended',
      error: ACCOUNT_UNDER_REVIEW_MESSAGE,
      retryable: false,
    });
  });

  it('refuses a banned account', async () => {
    const res = await checkMoneyInAllowed(async () => 'banned', 'u1');
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('account_banned');
  });

  it('fails closed with a retryable 503 when the status cannot be read', async () => {
    const res = await checkMoneyInAllowed(async () => {
      throw new Error('DB_TIMEOUT');
    }, 'u1');
    expect(res).toEqual({
      ok: false,
      status: 503,
      code: 'account_status_unavailable',
      error: ACCOUNT_STATUS_UNAVAILABLE_MESSAGE,
      retryable: true,
    });
  });

  it('reads the status of the caller it was given', async () => {
    const seen: string[] = [];
    await checkMoneyInAllowed(async (id) => {
      seen.push(id);
      return 'active';
    }, 'user-123');
    expect(seen).toEqual(['user-123']);
  });
});

describe('isPaymentsMoneyInRoute', () => {
  it('gates every route that can charge or store a way to pay', () => {
    expect(isPaymentsMoneyInRoute('POST', '/create-payment-intent')).toBe(true);
    expect(isPaymentsMoneyInRoute('POST', '/create-setup-intent')).toBe(true);
    expect(isPaymentsMoneyInRoute('POST', '/create-financial-connections-session')).toBe(true);
    expect(isPaymentsMoneyInRoute('POST', '/financial-connections-complete')).toBe(true);
    expect(isPaymentsMoneyInRoute('POST', '/methods')).toBe(true);
    expect(isPaymentsMoneyInRoute('POST', '/confirm')).toBe(true);
  });

  it('leaves reading and removing saved cards open', () => {
    expect(isPaymentsMoneyInRoute('GET', '/methods')).toBe(false);
    expect(isPaymentsMoneyInRoute('DELETE', '/methods/pm_123')).toBe(false);
    expect(isPaymentsMoneyInRoute('OPTIONS', '/create-payment-intent')).toBe(false);
  });

  it('names only routes that exist in the payments handler', () => {
    const source = read('supabase/functions/payments/index.ts');
    for (const r of PAYMENTS_MONEY_IN_ROUTES) {
      expect(source).toContain(`req.method === '${r.method}' && subPath === '${r.path}'`);
    }
  });
});

describe('handlers run the gate after auth and before any route', () => {
  it('payments: gate sits between the user lookup and the route dispatch', () => {
    const source = read('supabase/functions/payments/index.ts');
    const userIdAt = source.indexOf('const userId = user.id;');
    const gateAt = source.indexOf('isPaymentsMoneyInRoute(req.method, subPath)');
    const firstRouteAt = source.indexOf("subPath === '/create-payment-intent')");
    expect(userIdAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(userIdAt);
    expect(firstRouteAt).toBeGreaterThan(gateAt);
    const gateBlock = source.slice(gateAt, firstRouteAt);
    expect(gateBlock).toContain('checkMoneyInAllowed(');
    expect(gateBlock).toContain(".select('account_status')");
    expect(gateBlock).toContain('return reply(');
    expect(gateBlock).toContain('gate.status');
    expect(gateBlock).not.toContain('stripe.');
  });

  it('apple-pay: gate sits between auth and both routes', () => {
    const source = read('supabase/functions/apple-pay/index.ts');
    const authAt = source.indexOf("return jsonResponse({ error: 'Unauthorized' }, 401)\n  }\n\n");
    const gateAt = source.indexOf('checkMoneyInAllowed(');
    const firstRouteAt = source.indexOf("subPath === '/payment-intent'");
    expect(authAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(authAt);
    expect(firstRouteAt).toBeGreaterThan(gateAt);
    const gateBlock = source.slice(gateAt, firstRouteAt);
    expect(gateBlock).toContain(".select('account_status')");
    expect(gateBlock).toContain('gate.status');
    expect(gateBlock).not.toContain('stripe.');
  });
});
