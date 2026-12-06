/**
 * Platform fee parity: every place that computes the platform fee (PLATFORM_FEE_PERCENT) must agree to the
 * cent, for every amount a poster can name.
 *
 * Defect guarded (2026-11-04 Stripe dev-workflow audit): v1 wallet /release and
 * v2 bounty-payments /release computed the fee in floating-point dollars, which
 * rounds half-cents DOWN — $11.50 credited a $0.57 fee while v3 and the web
 * receipt (integer cents) said $0.58. 286 amounts in $0.01–$1,000 disagreed on
 * the server, and the client estimate disagreed on 102 more. The hunter was
 * shown one net and credited another.
 *
 * All paths now use supabase/functions/_shared/platform-fee.ts (server) and the
 * same arithmetic in lib/constants/fees.ts (client).
 */
import * as fs from 'fs';
import * as path from 'path';
import { calculateHunterEarnings, PLATFORM_FEE_PERCENT } from '../../lib/constants/fees';
import {
  PLATFORM_FEE_PERCENT as SERVER_FEE_PERCENT,
  platformFeePercentFromEnv,
  readPlatformFeeSetting,
  splitPlatformFeeCents,
  splitPlatformFeeDollars,
} from '../../supabase/functions/_shared/platform-fee';
import { hunterNetCents, platformFeePercent } from '../../supabase/functions/web-account/logic';

describe('one fee value for the app and the functions (8%, owner 2026-11-29)', () => {
  it('the app reads the same constant the functions check the secret against', () => {
    expect(PLATFORM_FEE_PERCENT).toBe(8);
    expect(SERVER_FEE_PERCENT).toBe(PLATFORM_FEE_PERCENT);
  });

  it('the secret equal to the app fee is accepted', () => {
    expect(readPlatformFeeSetting('8')).toEqual({ ok: true, percent: 8 });
    expect(readPlatformFeeSetting(' 8 ')).toEqual({ ok: true, percent: 8 });
    expect(platformFeePercentFromEnv('8')).toBe(8);
    expect(platformFeePercent('8')).toBe(8);
  });

  // REGRESSION (Whole-Job Test rerun 2026-11-29): staging had no secret and
  // its 2026-10-09 deploy defaulted to 5%, so helpers were told 8% and paid
  // at 5%. There is no default any more.
  it.each([undefined, null, '', '   '])('a missing secret (%p) fails loudly', (raw) => {
    expect(readPlatformFeeSetting(raw)).toMatchObject({ ok: false, code: 'platform_fee_not_configured' });
    expect(() => platformFeePercentFromEnv(raw)).toThrow(/PLATFORM_FEE_PERCENT is not set/);
    expect(() => platformFeePercent(raw)).toThrow(/PLATFORM_FEE_PERCENT is not set/);
  });

  it.each(['abc', '-1', '100', 'NaN'])('a secret that is not a percent (%p) fails loudly', (raw) => {
    expect(readPlatformFeeSetting(raw)).toMatchObject({ ok: false, code: 'platform_fee_not_configured' });
  });

  it.each(['5', '10', '8.5'])('a secret different from the app fee (%p) fails loudly', (raw) => {
    expect(readPlatformFeeSetting(raw)).toMatchObject({ ok: false, code: 'platform_fee_mismatch' });
    expect(() => platformFeePercentFromEnv(raw)).toThrow(/but the app shows 8%/);
  });

  it('release endpoints check the setting before moving money, with no 5% fallback', () => {
    for (const f of [
      'supabase/functions/wallet/index.ts',
      'supabase/functions/bounty-payments/index.ts',
      'supabase/functions/web-account/index.ts',
    ]) {
      const src = fs.readFileSync(path.join(__dirname, '../..', f), 'utf8');
      expect(src).not.toMatch(/PLATFORM_FEE_PERCENT'\) \?\? '\d+'/);
      expect(src).toContain("readPlatformFeeSetting(Deno.env.get('PLATFORM_FEE_PERCENT'))");
    }
    // The check comes before the first ledger write / Stripe call in each release.
    const wallet = fs.readFileSync(path.join(__dirname, '../..', 'supabase/functions/wallet/index.ts'), 'utf8');
    const wRelease = wallet.indexOf("subPath === '/release'");
    expect(wallet.indexOf('readPlatformFeeSetting(', wRelease)).toBeLessThan(wallet.indexOf(".from('wallet_transactions')", wRelease));
    const bp = fs.readFileSync(path.join(__dirname, '../..', 'supabase/functions/bounty-payments/index.ts'), 'utf8');
    const bpRelease = bp.indexOf("subPath === '/release'");
    expect(bp.indexOf('readPlatformFeeSetting(', bpRelease)).toBeLessThan(bp.indexOf('stripe.', bpRelease));
  });

  it('web-account refuses only the routes that show a take-home, not every route', () => {
    const src = fs.readFileSync(path.join(__dirname, '../..', 'supabase/functions/web-account/index.ts'), 'utf8');
    // The refusal is the catch's, reached when a take-home is computed...
    expect(src).toMatch(/err instanceof PlatformFeeSettingError[\s\S]{0,200}code: err\.code \}, 500\)/);
    // ...not a return before routing, which took /message and the rest down with it.
    const firstRoute = src.indexOf("subPath === '/overview'");
    expect(src.slice(0, firstRoute)).not.toMatch(/if \(!feeSetting\.ok\)[\s\S]{0,200}return reply/);
    // The routes that show no money never read the fee.
    const routeBody = (route: string) => {
      const start = src.indexOf(`subPath === '${route}'`);
      const next = src.indexOf('subPath === ', start + 1);
      return src.slice(start, next === -1 ? undefined : next);
    };
    for (const route of ['/message', '/accept', '/payout-link']) {
      expect(routeBody(route)).not.toMatch(/feePercent\(|payments\(|bountyState\(/);
    }
  });

  it('services/api keeps no 5% fee fallback', () => {
    const cfg = fs.readFileSync(path.join(__dirname, '../..', 'services/api/src/config/index.ts'), 'utf8');
    const wallet = fs.readFileSync(path.join(__dirname, '../..', 'services/api/src/services/consolidated-wallet-service.ts'), 'utf8');
    expect(cfg).not.toMatch(/STRIPE_PLATFORM_FEE_PERCENT', 5\)/);
    expect(wallet).not.toMatch(/platformFeePercent \|\| 5/);
  });
});

describe('splitPlatformFeeCents / splitPlatformFeeDollars', () => {
  it('REGRESSION: rounds a half-cent fee up ($11.50 → $0.58, not $0.57)', () => {
    expect(splitPlatformFeeDollars(11.5, 5)).toMatchObject({ platformFee: 0.58, hunterAmount: 10.92 });
    expect(splitPlatformFeeDollars(20.5, 5)).toMatchObject({ platformFee: 1.03, hunterAmount: 19.47 });
  });

  it('handles round numbers and zero', () => {
    expect(splitPlatformFeeDollars(100, 5)).toMatchObject({ platformFee: 5, hunterAmount: 95 });
    expect(splitPlatformFeeCents(0, 5)).toEqual({ amountCents: 0, feeCents: 0, hunterCents: 0 });
  });

  it('fee + net always equals the amount exactly, in cents', () => {
    for (let c = 1; c <= 100_000; c++) {
      const s = splitPlatformFeeCents(c, 5);
      if (s.feeCents + s.hunterCents !== c || s.feeCents < 0 || s.hunterCents < 0) {
        throw new Error(`bad split at ${c}¢: ${JSON.stringify(s)}`);
      }
    }
  });

  it('returns dollars with no float residue (exactly two decimals)', () => {
    for (let c = 1; c <= 100_000; c += 7) {
      const { platformFee, hunterAmount } = splitPlatformFeeDollars(c / 100, 5);
      expect(Math.round(platformFee * 100) / 100).toBe(platformFee);
      expect(Math.round(hunterAmount * 100) / 100).toBe(hunterAmount);
    }
  });
});

describe('parity across server, web receipt and client estimate ($0.01 – $1,000)', () => {
  it('REGRESSION: all four computations agree on every amount', () => {
    const mismatches: string[] = [];
    for (let c = 1; c <= 100_000; c++) {
      const dollars = c / 100;
      const server = splitPlatformFeeDollars(dollars, PLATFORM_FEE_PERCENT);
      const v3 = splitPlatformFeeCents(c, PLATFORM_FEE_PERCENT);
      const receiptNet = hunterNetCents(dollars, PLATFORM_FEE_PERCENT);
      const client = calculateHunterEarnings(dollars);
      const clientFeeCents = Math.round(client.fee * 100);
      const clientNetCents = Math.round(client.net * 100);
      if (
        server.feeCents !== v3.feeCents ||
        server.hunterCents !== receiptNet ||
        clientFeeCents !== v3.feeCents ||
        clientNetCents !== v3.hunterCents
      ) {
        mismatches.push(`$${dollars.toFixed(2)}`);
        if (mismatches.length >= 10) break;
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe('release endpoints use the shared split (source-level)', () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');
  const floatFee = /Math\.round\(\(\(\w+ \* PLATFORM_FEE_PERCENT\) \/ 100\) \* 100\) \/ 100/;

  it.each([
    ['supabase/functions/wallet/index.ts', 'splitPlatformFeeDollars('],
    ['supabase/functions/bounty-payments/index.ts', 'splitPlatformFeeDollars('],
    ['supabase/functions/bounty-payments/index.ts', 'splitPlatformFeeCents('],
  ])('%s calls %s and has no dollar-float fee left', (file, call) => {
    const src = read(file);
    expect(src).toContain(call);
    expect(src).not.toMatch(floatFee);
  });
});
