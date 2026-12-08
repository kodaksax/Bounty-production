import * as fs from 'fs';
import * as path from 'path';

import {
  approveReleaseReview,
  checkRefundNotHeld,
  checkReleaseHold,
  type HoldLookupClient,
} from '../../supabase/functions/_shared/release-hold';
import { recordRadarOutcome } from '../../supabase/functions/_shared/radar-outcome';
import { classifyRelease } from '../../supabase/functions/poster-web/logic';
import { interpretPaymentsRelease, interpretWalletRelease } from '../../supabase/functions/web-account/logic';
import { isReleaseHeldCode, isReleaseUnderReview, ReleaseUnderReviewError } from '../../lib/services/release-review';

const PARAMS = {
  bountyId: 'b',
  posterId: 'p',
  hunterId: 'h',
  grossAmount: 300,
  fundedAt: '2026-12-09T00:00:00.000Z',
  rail: 'v1' as const,
};

const rpcClient = (data: unknown, error: { message: string; code?: string } | null = null) => ({
  rpc: jest.fn(async () => ({ data, error })),
});

const lookup = (data: unknown, error: { message: string } | null = null): HoldLookupClient => ({
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data, error }) }) }) }),
});

describe('checkReleaseHold', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it('lets a release through only on an explicit "release"', async () => {
    await expect(checkReleaseHold(rpcClient({ decision: 'release' }), PARAMS)).resolves.toEqual({ ok: true });
  });

  it('answers a held release as release_pending with no transfer id', async () => {
    const result = await checkReleaseHold(rpcClient({ decision: 'hold', review_id: 'r1' }), PARAMS);
    expect(result).toMatchObject({
      ok: false,
      status: 409,
      body: { code: 'release_under_review', status: 'release_pending', released: false, reviewId: 'r1' },
    });
    expect((result as { body: Record<string, unknown> }).body.transferId).toBeUndefined();
  });

  it('keeps a rejected release held', async () => {
    const result = await checkReleaseHold(rpcClient({ decision: 'rejected' }), PARAMS);
    expect(result).toMatchObject({ ok: false, body: { code: 'release_review_rejected' } });
  });

  it.each([
    ['the function is missing', rpcClient(null, { message: 'not found', code: 'PGRST202' })],
    ['the answer is unreadable', rpcClient({ decision: 'maybe' })],
    ['the answer is empty', rpcClient(null)],
    ['the call throws', { rpc: jest.fn(async () => { throw new Error('network'); }) }],
  ])('refuses to release when %s', async (_name, client) => {
    await expect(checkReleaseHold(client, PARAMS)).resolves.toMatchObject({
      ok: false,
      status: 503,
      body: { code: 'release_check_unavailable', retryable: true },
    });
  });
});

describe('checkRefundNotHeld', () => {
  beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it.each([null, { status: 'approved' }, { status: 'superseded' }])('allows %p', async row => {
    await expect(checkRefundNotHeld(lookup(row), 'b')).resolves.toEqual({ ok: true });
  });

  it.each(['release_pending', 'rejected'])('blocks a %s bounty', async status => {
    await expect(checkRefundNotHeld(lookup({ id: 'r', status }), 'b')).resolves.toMatchObject({ ok: false, status: 409 });
  });

  it('blocks when it cannot tell', async () => {
    await expect(checkRefundNotHeld(lookup(null, { message: 'down' }), 'b')).resolves.toMatchObject({ ok: false, status: 503 });
  });
});

describe('approveReleaseReview', () => {
  const args = { reviewId: 'r', adminId: 'a', bountyId: 'b', rails: ['v1' as const] };

  it('returns whose release to run', async () => {
    await expect(
      approveReleaseReview(rpcClient({ poster_id: 'p', hunter_id: 'h', rail: 'v1' }), args)
    ).resolves.toEqual({ ok: true, posterId: 'p', hunterId: 'h', rail: 'v1' });
  });

  it('refuses a caller the database says is not an admin', async () => {
    await expect(
      approveReleaseReview(rpcClient(null, { message: 'admin_only', code: '42501' }), args)
    ).resolves.toMatchObject({ ok: false, status: 403 });
  });
});

describe('recordRadarOutcome', () => {
  it('stores ids and Radar enums, and nothing about the card', async () => {
    const client = { rpc: jest.fn(async () => ({ error: null })) };
    const result = await recordRadarOutcome({
      client,
      paymentIntent: { id: 'pi_1', latest_charge: 'ch_1', metadata: { user_id: 'u', purpose: 'wallet_deposit' } },
      retrieveCharge: async () =>
        ({
          id: 'ch_1',
          amount: 30000,
          created: 1_790_000_000,
          outcome: { type: 'blocked', risk_level: 'highest', risk_score: 92, reason: 'highest_risk_level' },
          billing_details: { email: 'x@example.com' },
          payment_method_details: { card: { last4: '4242' } },
        }) as never,
    });
    expect(result).toBe('recorded');
    const [fn, sent] = client.rpc.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(fn).toBe('fn_record_radar_outcome');
    expect(sent).toMatchObject({ p_user_id: 'u', p_amount: 300, p_outcome_type: 'blocked', p_risk_level: 'highest' });
    expect(JSON.stringify(sent)).not.toMatch(/4242|example\.com/);
  });

  it('never throws into the webhook', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      recordRadarOutcome({
        client: { rpc: jest.fn() },
        paymentIntent: { id: 'pi', latest_charge: 'ch', metadata: { user_id: 'u' } },
        retrieveCharge: async () => { throw new Error('stripe down'); },
      })
    ).resolves.toBe('error');
    jest.restoreAllMocks();
  });
});

describe('what the poster is told', () => {
  const held = { code: 'release_under_review', status: 'release_pending', released: false, error: 'Being checked.' };

  it('never calls a held payment "on its way" on the web checkout page', () => {
    const result = classifyRelease(409, held);
    expect(result.outcome).toBe('support_will_finish');
    expect(result.message).not.toMatch(/on its way/i);
  });

  it('is not read as released by the web account page', () => {
    expect(interpretPaymentsRelease(409, held).ok).toBe(false);
    expect(interpretWalletRelease(409, held).ok).toBe(false);
  });

  it('is recognised by the app', () => {
    expect(isReleaseHeldCode(held.code)).toBe(true);
    expect(isReleaseUnderReview(new ReleaseUnderReviewError('x'))).toBe(true);
    expect(isReleaseUnderReview(new Error('x'))).toBe(false);
  });
});

// The edge functions run on Deno and are not importable here, so pin the order
// that matters in their source: ask, then move money.
describe('release endpoints ask before they move money', () => {
  const read = (file: string) =>
    fs.readFileSync(path.join(__dirname, '../../supabase/functions', file), 'utf8').replace(/\r\n/g, '\n');
  const before = (source: string, first: string, second: string) => {
    expect(source.indexOf(first)).toBeGreaterThan(-1);
    expect(source.indexOf(second)).toBeGreaterThan(source.indexOf(first));
  };

  it('v1 checks before writing the release row', () => {
    const source = read('wallet/index.ts');
    before(source, 'const hold = await checkReleaseHold(', "type: 'release',\n              amount: hunterAmount");
  });

  it('v3 checks before capturing the card', () => {
    before(read('bounty-payments/index.ts'), 'const v3Hold = await checkReleaseHold(', 'stripe.paymentIntents.capture(');
  });

  it('v2 checks before creating the transfer', () => {
    const source = read('bounty-payments/index.ts');
    const hold = source.indexOf('const hold = await checkReleaseHold(');
    expect(hold).toBeGreaterThan(-1);
    expect(source.indexOf('transfer = await stripe.transfers.create(', hold)).toBeGreaterThan(hold);
  });

  it('both refund routes look for a hold before the owner refund claim', () => {
    before(read('wallet/index.ts'), 'checkRefundNotHeld(', 'await checkOwnerRefundGate(');
    before(read('bounty-payments/index.ts'), 'await checkRefundNotHeld(', 'await checkOwnerRefundGate(');
  });
});
