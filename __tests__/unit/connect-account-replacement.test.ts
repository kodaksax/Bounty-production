import fs from 'fs';
import path from 'path';
import vm from 'vm';
import ts from 'typescript';
import {
  hasNonzeroStripeBalance,
  reserveAccountOperation,
  finishAccountOperation,
  isDefinitiveStripeRejection,
  isDefinitiveDatabaseRejection,
  withdrawalAccountMatches,
} from '../../supabase/functions/_shared/connect-account-operations';

const source = fs.readFileSync(path.join(__dirname, '../../supabase/functions/connect/index.ts'), 'utf8');
const migration = fs.readFileSync(path.join(__dirname, '../../supabase/migrations/20261006230000_connect_account_replacement.sql'), 'utf8');
const onboardingScreen = fs.readFileSync(path.join(__dirname, '../../app/wallet/connect/embedded-onboarding.tsx'), 'utf8');
const withdrawalScreen = fs.readFileSync(path.join(__dirname, '../../components/withdraw-with-bank-screen.tsx'), 'utf8');
const operations = require('../../supabase/functions/_shared/connect-account-operations');

describe('legacy withdrawal identity compatibility', () => {
  function database(data: unknown, error: unknown = null) {
    const query: any = {
      select: jest.fn(() => query), eq: jest.fn(() => query), limit: jest.fn(() => query),
      maybeSingle: jest.fn(async () => ({ data, error })),
    };
    return { from: jest.fn(() => query) } as any;
  }

  test('allows an unrecorded legacy identity only before a completed replacement', async () => {
    await expect(withdrawalAccountMatches(database(null), 'user', null, 'acct_active')).resolves.toBe(true);
    await expect(withdrawalAccountMatches(database({ id: 'replacement' }), 'user', null, 'acct_active')).resolves.toBe(false);
  });

  test('rejects known mismatches and fails closed on history lookup errors', async () => {
    await expect(withdrawalAccountMatches(database(null), 'user', 'acct_old', 'acct_active')).resolves.toBe(false);
    await expect(withdrawalAccountMatches(database(null), 'user', 'acct_active', 'acct_active')).resolves.toBe(true);
    await expect(withdrawalAccountMatches(database(null, { message: 'unavailable' }), 'user', null, 'acct_active')).rejects.toThrow(/historical payout identity/);
  });

  test('new account-operation records do not prevent profile deletion', () => {
    expect(migration.match(/REFERENCES public\.profiles\(id\) ON DELETE CASCADE/g)).toHaveLength(2);
  });
});

function replacementHarness() {
  const profile = {
    id: 'user', stripe_connect_account_id: 'acct_old', balance: 123,
    stripe_connect_onboarded_at: '2026-01-01', account_status: 'active',
  };
  const replacement = {
    id: 'replacement', user_id: 'user', old_account_id: 'acct_old',
    candidate_account_id: null as string | null, country: 'US', email: 'test@example.com',
    manual_payouts: true, state: 'pending', created_at: new Date().toISOString(),
  };
  let saveFails = false;
  let operationActive = false;
  let walletRow: any = null;
  let appUrl: string | undefined = 'https://bountyfinder.app';
  let handler: (request: Request) => Promise<Response>;
  const db: any = {
    auth: { getUser: jest.fn(async () => ({ data: { user: { id: 'user' } } })) },
    from: jest.fn((table: string) => {
      const filters: Array<[string, unknown]> = [];
      let patch: any;
      const result = () => {
        const row: any = table === 'profiles' ? profile
          : table === 'wallet_transactions' ? walletRow : replacement;
        if (!row) return { data: null, error: null };
        if (filters.some(([key, value]) => row[key] !== value)) return { data: null, error: null };
        if (patch && saveFails) return { data: null, error: { message: 'database unavailable' } };
        if (patch) Object.assign(row, patch);
        return { data: { ...row }, error: null };
      };
      const query: any = {
        select: () => query,
        eq: (key: string, value: unknown) => { filters.push([key, value]); return query; },
        is: (key: string, value: unknown) => { filters.push([key, value]); return query; },
        not: () => query,
        update: (value: unknown) => { patch = value; return query; },
        insert: (value: unknown) => { walletRow = { id: 'withdrawal', ...(value as any) }; patch = value; return query; },
        maybeSingle: async () => result(),
        limit: () => query, order: () => query, gte: () => query, in: () => query,
        single: async () => result(),
        then: (resolve: any) => Promise.resolve(result()).then(resolve),
      };
      return query;
    }),
    rpc: jest.fn(async (name: string, args: any) => {
      // Withdrawal rate limiter (withdrawal-guard.test.ts covers it); always
      // allow here so these tests exercise account-replacement safety only.
      if (name === 'reserve_withdrawal_attempt') {
        return { data: [{ allowed: true, attempt_id: 'attempt', reason: null, retry_after_seconds: 0 }], error: null };
      }
      if (name === 'reserve_connect_account_operation') {
        if (operationActive || walletRow?.status === 'pending' || replacement.state === 'pending' || profile.stripe_connect_account_id !== args.p_account_id) {
          return { data: null, error: { message: 'busy or stale' } };
        }
        operationActive = true;
        return { data: 'operation', error: null };
      }
      if (name === 'finish_connect_account_operation') {
        operationActive = false;
        return { data: null, error: null };
      }
      if (name === 'complete_connect_account_replacement') {
        if (replacement.state !== 'pending' || profile.stripe_connect_account_id !== replacement.old_account_id) {
          return { error: { message: 'canceled or stale' } };
        }
        profile.stripe_connect_account_id = args.p_candidate_account_id;
        replacement.state = 'completed';
      }
      return { data: replacement, error: null };
    }),
  };
  const stripe: any = {
    accounts: {
      retrieve: jest.fn(async (id: string) => ({
        id, type: 'express', country: 'US', payouts_enabled: true,
        metadata: { user_id: 'user', replacement_id: replacement.id },
      })),
      create: jest.fn(async () => ({ id: 'acct_new' })),
    },
    balance: { retrieve: jest.fn(async () => ({ available: [{ amount: 0, currency: 'usd' }], pending: [] })) },
    payouts: {
      list: jest.fn(() => (async function* () {})()),
      create: jest.fn(async () => ({ id: 'po_native', status: 'pending', arrival_date: 123 })),
    },
    accountLinks: { create: jest.fn(async () => ({ url: 'https://connect.stripe.com/setup' })) },
  };
  class StripeMock {
    static createFetchHttpClient() { return {}; }
    constructor() { return stripe; }
  }
  const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  vm.runInNewContext(code, {
    exports: {},
    require: (specifier: string) => {
      if (specifier.includes('supabase-js')) return { createClient: () => db };
      if (specifier === 'npm:stripe@14') return { __esModule: true, default: StripeMock };
      if (specifier.includes('connect-account-operations')) return operations;
      if (specifier.includes('payout-audit')) return { writePayoutAudit: jest.fn() };
      if (specifier.includes('payout-state')) return require('../../supabase/functions/_shared/payout-state');
      if (specifier.includes('failed-payout-reversal')) return require('../../supabase/functions/_shared/failed-payout-reversal');
      if (specifier.includes('withdrawal-guard')) return require('../../supabase/functions/_shared/withdrawal-guard');
      if (specifier.includes('connected-app')) return require('../../supabase/functions/_shared/connected-app');
      return {};
    },
    Deno: {
      serve: (callback: typeof handler) => { handler = callback; },
      env: { get: (key: string) => key === 'APP_URL' ? appUrl
        : key === 'CONNECT_NATIVE_PAYOUTS' ? 'true' : 'test-config' },
    },
    crypto: { randomUUID: () => 'request' },
    Request, Response, URL, Date, console: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
  });
  return {
    db, stripe, profile, replacement,
    failSave: (value: boolean) => { saveFails = value; },
    setAppUrl: (value: string | undefined) => { appUrl = value; },
    request: (body: unknown = { replacementId: replacement.id }, token = 'test-session', route = 'replace-account') =>
      handler(new Request('https://test.example/connect/' + route, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })),
  };
}

describe('replacement account safety', () => {
  test('withdrawal onboarding errors offer the existing guarded replacement flow', () => {
    expect(withdrawalScreen).toContain("eligibility.connectedAccountExists === null");
    expect(onboardingScreen).toContain("params.hasExistingAccount === 'true'");
    expect(onboardingScreen).toContain('canOfferAccountReplacement && !replacementId');
    expect(onboardingScreen).toContain('prepareAccountReplacement(entryCountry)');
    expect(onboardingScreen).toContain("...(entryCountry ? { country: entryCountry } : {})");
    expect(onboardingScreen).toContain("source: 'account_replacement'");
    expect(onboardingScreen).toContain('if (replacingAccountRef.current) return;');
    expect(onboardingScreen).toContain("navigation.addListener('beforeRemove'");
    expect(onboardingScreen).toContain('if (!isScreenFocusedRef.current) return;');
    expect(onboardingScreen).toContain('BackHandler.addEventListener');
    expect(onboardingScreen).toContain('gestureEnabled: !returnTo && !isReplacingAccount');
    expect(onboardingScreen).toContain('profile?.stripe_connect_account_linked');
  });

  test.each([
    { available: [{ amount: 1, currency: 'eur' }], pending: [] },
    { available: [], pending: [{ amount: -1, currency: 'usd' }] },
    { available: [{ amount: 0, source_types: { card: 1, bank_account: -1 } }], pending: [] },
    { available: [], pending: [], connect_reserved: [{ amount: -10 }] },
    { available: [], pending: [], instant_available: [{ amount: 0, net_available: [{ amount: 2 }] }] },
    { available: [], pending: [], issuing: { available: [{ amount: 4 }] } },
    null,
    { pending: [] },
    { available: [{}], pending: [] },
  ])('rejects nonzero or malformed balance %p', value => {
    expect(hasNonzeroStripeBalance(value)).toBe(true);
  });

  test('accepts a drained multi-currency account', () => {
    expect(hasNonzeroStripeBalance({
      available: [{ amount: 0, currency: 'usd', source_types: { card: 0 } }, { amount: 0, currency: 'eur' }],
      pending: [], connect_reserved: [{ amount: 0 }],
    })).toBe(false);
  });

  test('creates a NEW Express account with per-replacement Stripe idempotency and server-owned links', async () => {
    const h = replacementHarness();
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(h.stripe.accounts.create).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'express', country: 'US', metadata: { user_id: 'user', replacement_id: 'replacement' } }),
      { idempotencyKey: 'connect_replacement_replacement' }
    );
    expect(h.db.rpc).toHaveBeenCalledWith('complete_connect_account_replacement', {
      p_user_id: 'user', p_replacement_id: 'replacement', p_candidate_account_id: 'acct_new',
    });
    expect(h.profile.balance).toBe(123);
    expect(h.stripe.accountLinks.create).toHaveBeenCalledWith(expect.objectContaining({
      account: 'acct_new',
      refresh_url: 'https://bountyfinder.app/wallet/connect/refresh?replacementId=replacement',
      return_url: 'https://bountyfinder.app/wallet/connect/return',
    }));
  });

  test('replacement callback URLs use the configured environment app URL', async () => {
    const h = replacementHarness();
    h.setAppUrl('https://staging.example');
    expect((await h.request()).status).toBe(200);
    expect(h.stripe.accountLinks.create).toHaveBeenCalledWith(expect.objectContaining({
      refresh_url: 'https://staging.example/wallet/connect/refresh?replacementId=replacement',
      return_url: 'https://staging.example/wallet/connect/return',
    }));
  });

  test.each(['create-account-link', 'create-account-session'])(
    '/%s keeps the account-creation reservation after an uncertain Stripe failure',
    async route => {
      const h = replacementHarness();
      h.profile.stripe_connect_account_id = null;
      h.replacement.state = 'canceled';
      h.stripe.accounts.create.mockRejectedValue({ type: 'StripeConnectionError' });

      expect((await h.request({}, 'test-session', route)).status).toBe(503);
      expect(h.db.rpc).not.toHaveBeenCalledWith('finish_connect_account_operation', expect.anything());
      expect((await h.request({}, 'test-session', route)).status).not.toBe(200);
      expect(h.stripe.accounts.create).toHaveBeenCalledTimes(1);
    }
  );

  test('blocks pending payouts on later pages without creating or swapping accounts', async () => {
    const h = replacementHarness();
    h.stripe.payouts.list.mockImplementation(() => (async function* () {
      yield { status: 'paid' }; yield { status: 'in_transit' };
    })());
    expect((await h.request()).status).toBe(409);
    expect(h.stripe.accounts.create).not.toHaveBeenCalled();
    expect(h.profile.stripe_connect_account_id).toBe('acct_old');
  });

  test('fails closed on Stripe balance failure', async () => {
    const h = replacementHarness();
    h.stripe.balance.retrieve.mockRejectedValue(new Error('provider unavailable'));
    expect((await h.request()).status).toBe(500);
    expect(h.stripe.accounts.create).not.toHaveBeenCalled();
    expect(h.profile.stripe_connect_account_id).toBe('acct_old');
  });

  test('a database failure retains the old account; retry reuses identical create parameters/key', async () => {
    const h = replacementHarness();
    h.failSave(true);
    expect((await h.request()).status).toBe(503);
    expect(h.profile.stripe_connect_account_id).toBe('acct_old');
    h.failSave(false);
    expect((await h.request()).status).toBe(200);
    expect(h.stripe.accounts.create.mock.calls[0]).toEqual(h.stripe.accounts.create.mock.calls[1]);
  });

  test('lost successful response resumes the candidate, not another account', async () => {
    const h = replacementHarness();
    expect((await h.request()).status).toBe(200);
    expect((await h.request()).status).toBe(200);
    expect(h.stripe.accounts.create).toHaveBeenCalledTimes(1);
  });

  test('cancellation during Stripe creation cannot swap the profile', async () => {
    const h = replacementHarness();
    h.stripe.accounts.create.mockImplementation(async () => {
      h.replacement.state = 'canceled';
      return { id: 'acct_new' };
    });
    expect((await h.request()).status).toBe(409);
    expect(h.profile.stripe_connect_account_id).toBe('acct_old');
    expect(h.replacement.candidate_account_id).toBe('acct_new');
    expect(h.stripe.accountLinks.create).not.toHaveBeenCalled();
  });

  test('stale active identity cannot issue onboarding to an old candidate', async () => {
    const h = replacementHarness();
    h.replacement.state = 'completed';
    h.replacement.candidate_account_id = 'acct_new';
    h.profile.stripe_connect_account_id = 'acct_other';
    expect((await h.request()).status).toBe(409);
    expect(h.stripe.accountLinks.create).not.toHaveBeenCalled();
  });

  test('expired unknown create attempts cannot replay a pruned Stripe key', async () => {
    const h = replacementHarness();
    h.replacement.created_at = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    expect((await h.request()).status).toBe(409);
    expect(h.stripe.accounts.create).not.toHaveBeenCalled();
  });

  test('native payout cannot use a stale account read after a concurrent replacement', async () => {
    const h = replacementHarness();
    h.replacement.state = 'completed';
    h.stripe.balance.retrieve.mockImplementation(async () => {
      h.profile.stripe_connect_account_id = 'acct_new';
      return { available: [{ amount: 1000, currency: 'usd' }], pending: [] };
    });
    expect((await h.request({ amount: 10 }, 'test-session', 'payout')).status).toBe(409);
    expect(h.stripe.payouts.create).not.toHaveBeenCalled();
    expect(h.profile.balance).toBe(123);
  });

  test('a concurrent pending replacement blocks native money movement', async () => {
    const h = replacementHarness();
    h.stripe.balance.retrieve.mockResolvedValue({ available: [{ amount: 1000, currency: 'usd' }], pending: [] });
    expect((await h.request({ amount: 10 }, 'test-session', 'payout')).status).toBe(409);
    expect(h.stripe.payouts.create).not.toHaveBeenCalled();
  });

  test('uncertain native Stripe outcome retains its durable gate and blocks a second payout', async () => {
    const h = replacementHarness();
    h.replacement.state = 'completed';
    h.stripe.balance.retrieve.mockResolvedValue({ available: [{ amount: 1000, currency: 'usd' }], pending: [] });
    h.stripe.payouts.create.mockRejectedValue({ type: 'StripeConnectionError' });
    expect((await h.request({ amount: 10 }, 'test-session', 'payout')).status).toBe(503);
    expect(h.db.rpc).not.toHaveBeenCalledWith('finish_connect_account_operation', expect.anything());
    expect((await h.request({ amount: 10 }, 'test-session', 'payout')).status).toBe(409);
    expect(h.stripe.payouts.create).toHaveBeenCalledTimes(1);
    expect(h.profile.balance).toBe(123);
  });

  test('native payout history failure retains its durable gate', async () => {
    const h = replacementHarness();
    h.replacement.state = 'completed';
    h.stripe.balance.retrieve.mockResolvedValue({ available: [{ amount: 1000, currency: 'usd' }], pending: [] });
    h.failSave(true);
    const response = await h.request({ amount: 10 }, 'test-session', 'payout');
    expect(response.status).toBe(200);
    expect((await response.json()).warning).toContain('support');
    expect(h.db.rpc).not.toHaveBeenCalledWith('finish_connect_account_operation', expect.anything());
  });

  test('normal native success finishes only after persisting history and never touches legacy balance', async () => {
    const h = replacementHarness();
    h.replacement.state = 'completed';
    h.stripe.balance.retrieve.mockResolvedValue({ available: [{ amount: 1000, currency: 'usd' }], pending: [] });
    expect((await h.request({ amount: 10 }, 'test-session', 'payout')).status).toBe(200);
    expect(h.db.rpc).toHaveBeenCalledWith('finish_connect_account_operation', { p_operation_id: 'operation' });
    expect(h.profile.balance).toBe(123);
    expect((await h.request({ amount: 10 }, 'test-session', 'payout')).status).toBe(409);
    expect(h.stripe.payouts.create).toHaveBeenCalledTimes(1);
  });
});

describe('durable reservation and migration contracts', () => {
  test('reservations pass the expected active identity to the database and fail closed', async () => {
    const db: any = { rpc: jest.fn(async () => ({ data: null, error: { message: 'busy or stale' } })) };
    await expect(reserveAccountOperation(db, 'user', 'acct_old', 'native_payout', 'attempt'))
      .rejects.toThrow(/reconciliation/);
    expect(db.rpc).toHaveBeenCalledWith('reserve_connect_account_operation', {
      p_user_id: 'user', p_account_id: 'acct_old', p_kind: 'native_payout', p_operation_key: 'attempt',
    });
    db.rpc.mockResolvedValue({ error: { message: 'database unavailable' } });
    await expect(finishAccountOperation(db, 'operation')).rejects.toThrow(/support/);
  });

  test('network/API/idempotency errors are uncertain, not definitive rejections', () => {
    for (const type of ['StripeConnectionError', 'StripeAPIError', 'StripeIdempotencyError', undefined]) {
      expect(isDefinitiveStripeRejection({ type })).toBe(false);
    }
    expect(isDefinitiveStripeRejection({ type: 'StripeInvalidRequestError' })).toBe(true);
    expect(isDefinitiveDatabaseRejection({ code: '23505' })).toBe(true);
    expect(isDefinitiveDatabaseRejection({ code: 'P0001' })).toBe(true);
    expect(isDefinitiveDatabaseRejection({ code: '08006' })).toBe(false);
    expect(isDefinitiveDatabaseRejection({ message: 'network failure' })).toBe(false);
  });

  test('profile lock, active-operation uniqueness and client isolation are present; no expiry unlocks', () => {
    expect(migration).toContain('FOR UPDATE');
    expect(migration).toContain("WHERE state = 'active'");
    expect(migration).toContain('v_account IS DISTINCT FROM p_account_id');
    expect(migration).toContain('ENABLE ROW LEVEL SECURITY');
    expect(migration).toContain('FROM PUBLIC, anon, authenticated');
    expect(migration).not.toMatch(/DELETE FROM (?:public\.)?(?:wallet_transactions|reconciliation_findings)/i);
    expect(migration).not.toMatch(/UPDATE (?:public\.)?(?:wallet_transactions|reconciliation_findings)/i);
    expect(migration).not.toMatch(/state\s*=\s*'finished'.*(?:interval|created_at)/i);
    for (const field of ['stripe_connect_onboarded_at = NULL', 'stripe_connect_payouts_enabled = false',
      'stripe_connect_charges_enabled = false', 'stripe_connect_onboarding_complete = false',
      'stripe_connect_requirements = NULL', 'payout_failed_at = NULL']) expect(migration).toContain(field);
  });

  test('initial account creation keeps reservations on uncertain Stripe errors', () => {
    const creationCatches = [...source.matchAll(
      /\.catch\(async error => \{([\s\S]*?)\}\);/g
    )].filter(([, body]) => body.includes('finishAccountOperation(supabase, creationOperation)'));
    expect(creationCatches).toHaveLength(2);
    for (const [, body] of creationCatches) {
      expect(body).toContain('if (isDefinitiveStripeRejection(error))');
      expect(body).toContain('throw error;');
    }
  });

  test('withdrawal account identities cannot be rewritten after insertion', () => {
    expect(migration).toContain(
      'BEFORE INSERT OR UPDATE OF status, stripe_connect_account_id ON public.wallet_transactions'
    );
    expect(migration).toMatch(
      /TG_OP = 'UPDATE' AND OLD\.type = 'withdrawal'[\s\S]*?OLD\.stripe_connect_account_id IS DISTINCT FROM NEW\.stripe_connect_account_id[\s\S]*?Historical withdrawal payout account cannot be changed/
    );
  });

  test('every financial path reserves before moving money and stale retries retain their original identity', () => {
    const nativeStart = source.indexOf('async function handleConnectNativePayout');
    const nativeEnd = source.indexOf('interface InstantCardSummary', nativeStart);
    const native = source.slice(nativeStart, nativeEnd > nativeStart ? nativeEnd : source.indexOf('Deno.serve', nativeStart));
    expect(native.indexOf('reserveAccountOperation(')).toBeLessThan(native.indexOf('stripe.payouts.create('));
    for (const start of ['/transfer', '/retry-transfer']) {
      const startIndex = source.indexOf(`if (subPath === '${start}')`);
      const block = source.slice(startIndex, source.indexOf(`if (req.method === 'GET' && isPayoutsPath)`, startIndex));
      expect(block.indexOf('reserveAccountOperation(')).toBeLessThan(block.indexOf('transfer = await stripe.transfers.create('));
    }
    const releases = fs.readFileSync(path.join(__dirname, '../../supabase/functions/bounty-payments/index.ts'), 'utf8');
    expect(releases.indexOf("'bounty_release_v3'")).toBeLessThan(releases.indexOf('stripe.paymentIntents.capture(', releases.indexOf("'bounty_release_v3'")));
    expect(releases.indexOf("'bounty_release_v2'")).toBeLessThan(releases.indexOf('transfer = await stripe.transfers.create('));
    const admin = fs.readFileSync(path.join(__dirname, '../../supabase/functions/admin-withdrawals/index.ts'), 'utf8');
    expect(admin.indexOf("'admin_retry'")).toBeLessThan(admin.indexOf("rpc('retry_failed_withdrawal'"));
    expect(admin).toContain('withdrawalAccountMatches(supabase, targetUserId, t.stripe_connect_account_id, p.stripe_connect_account_id)');
    expect(source).toContain('withdrawalAccountMatches(supabase, userId, t.stripe_connect_account_id, p.stripe_connect_account_id)');
  });

  test('webhook writes use account CAS and old payouts resolve exact historical identities', () => {
    const webhooks = fs.readFileSync(path.join(__dirname, '../../supabase/functions/webhooks/index.ts'), 'utf8');
    expect(webhooks).toContain(".eq('id', userId).eq('stripe_connect_account_id', account.id).select('id').maybeSingle()");
    expect(webhooks).toContain('if (!updatedProfile) return;');
    expect(webhooks).toContain(".eq('type', 'withdrawal').eq('stripe_payout_id', payout.id)");
    expect(webhooks).toContain(".eq('stripe_connect_account_id', accountId).maybeSingle()");
  });

  test('replacement browser is ephemeral and nonopening results are retryable without optimistic proof', () => {
    const onboarding = fs.readFileSync(path.join(__dirname, '../../app/wallet/connect/embedded-onboarding.tsx'), 'utf8');
    expect(onboarding).toContain('preferEphemeralSession: !!replacementId');
    expect(onboarding).toContain("result.type === 'locked' || result.type === 'opened'");
    expect(onboarding).toContain('if (!replacementId) await supabase');
    expect(onboarding).toContain("replacementId ? 'replace-account' : 'create-account-link'");
  });
});

describe('closed (deleted) old Stripe account', () => {
  const goneError = (id: string) => ({
    type: 'StripeInvalidRequestError',
    message: `No such account: '${id}'.`,
  });

  function closedAccountHarness() {
    const h = replacementHarness();
    const live = h.stripe.accounts.retrieve.getMockImplementation();
    h.stripe.accounts.retrieve.mockImplementation(async (id: string) => {
      if (id === 'acct_old') throw goneError(id);
      return live(id);
    });
    return h;
  }

  test('recognises only a gone-account error for the named account', () => {
    expect(operations.isConnectedAccountGoneError(goneError('acct_old'), 'acct_old')).toBe(true);
    expect(operations.isConnectedAccountGoneError(goneError('acct_other'), 'acct_old')).toBe(false);
    expect(operations.isConnectedAccountGoneError({ type: 'StripeAuthenticationError', message: 'Expired API Key provided' }, 'acct_old')).toBe(false);
    expect(operations.isConnectedAccountGoneError({ type: 'StripePermissionError', message: 'restricted key lacks permission' }, 'acct_old')).toBe(false);
    expect(operations.isConnectedAccountGoneError({
      type: 'StripePermissionError',
      message: "The provided key does not have access to account 'acct_old' (or that account does not exist). Application access may have been revoked.",
    }, 'acct_old')).toBe(false);
  });

  test('prepare starts a replacement for the closed account with a default country', async () => {
    const h = closedAccountHarness();
    const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
    expect(response.status).toBe(200);
    expect(h.db.rpc).toHaveBeenCalledWith('begin_connect_account_replacement', expect.objectContaining({
      p_user_id: 'user', p_account_id: 'acct_old', p_country: 'US',
    }));
  });

  test('prepare preserves the selected country when the old account is closed', async () => {
    const h = closedAccountHarness();
    const response = await h.request({ confirmed: true, country: 'CA' }, 'test-session', 'prepare-account-replacement');
    expect(response.status).toBe(200);
    expect(h.db.rpc).toHaveBeenCalledWith('begin_connect_account_replacement', expect.objectContaining({
      p_country: 'CA',
    }));
  });

  test('replace-account skips Stripe-side checks on the closed account and swaps to a new one', async () => {
    const h = closedAccountHarness();
    const response = await h.request();
    expect(response.status).toBe(200);
    expect(h.stripe.balance.retrieve).not.toHaveBeenCalledWith({ stripeAccount: 'acct_old' });
    expect(h.stripe.payouts.list).not.toHaveBeenCalled();
    expect(h.stripe.accounts.create).toHaveBeenCalledTimes(1);
    expect(h.profile.stripe_connect_account_id).toBe('acct_new');
    expect(h.profile.balance).toBe(123);
  });

  test('a broken platform key is still reported as a platform outage, not a closed account', async () => {
    const h = closedAccountHarness();
    h.stripe.balance.retrieve.mockRejectedValue({ type: 'StripeAuthenticationError', message: 'Expired API Key provided' });
    const response = await h.request();
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe('platform_unavailable');
    expect(h.stripe.accounts.create).not.toHaveBeenCalled();
    expect(h.profile.stripe_connect_account_id).toBe('acct_old');
  });

  test('ambiguous permission errors fail closed without swapping the account', async () => {
    const h = replacementHarness();
    h.stripe.accounts.retrieve.mockRejectedValue({
      type: 'StripePermissionError',
      message: "The provided key does not have access to account 'acct_old' (or that account does not exist). Application access may have been revoked.",
    });
    const response = await h.request();
    expect(response.status).not.toBe(200);
    expect(h.stripe.accounts.create).not.toHaveBeenCalled();
    expect(h.profile.stripe_connect_account_id).toBe('acct_old');
  });

  describe('deleted Express account: retrieve is denied, account links say it is missing (#1108)', () => {
    const deniedError = (id: string) => ({
      type: 'StripePermissionError',
      message: `The provided key 'sk_live_***' does not have access to account '${id}' (or that account does not exist). Application access may have been revoked.`,
    });

    function deletedAccountHarness() {
      const h = replacementHarness();
      const live = h.stripe.accounts.retrieve.getMockImplementation();
      h.stripe.accounts.retrieve.mockImplementation(async (id: string) => {
        if (id === 'acct_old') throw deniedError(id);
        return live(id);
      });
      const link = h.stripe.accountLinks.create.getMockImplementation();
      h.stripe.accountLinks.create.mockImplementation(async (params: any) => {
        if (params.account === 'acct_old') throw goneError('acct_old');
        return link(params);
      });
      const findingUpdates: Array<{ patch: any; filters: Array<[string, unknown]> }> = [];
      const from = h.db.from.getMockImplementation();
      h.db.from.mockImplementation((table: string) => {
        if (table !== 'reconciliation_findings') return from(table);
        const entry = { patch: null as any, filters: [] as Array<[string, unknown]> };
        const query: any = {
          update: (patch: unknown) => { entry.patch = patch; findingUpdates.push(entry); return query; },
          eq: (key: string, value: unknown) => { entry.filters.push([key, value]); return query; },
          is: (key: string, value: unknown) => { entry.filters.push([key, value]); return query; },
          then: (resolve: any) => Promise.resolve({ data: null, error: null }).then(resolve),
        };
        return query;
      });
      return { ...h, findingUpdates };
    }

    test('recognises only an access-denied error naming the account', () => {
      expect(operations.isConnectedAccountAccessDeniedError(deniedError('acct_old'), 'acct_old')).toBe(true);
      expect(operations.isConnectedAccountAccessDeniedError(deniedError('acct_other'), 'acct_old')).toBe(false);
      expect(operations.isConnectedAccountAccessDeniedError({ type: 'StripePermissionError', message: 'restricted key lacks permission' }, 'acct_old')).toBe(false);
      expect(operations.isConnectedAccountAccessDeniedError({ type: 'StripeAuthenticationError', message: 'Expired API Key provided' }, 'acct_old')).toBe(false);
    });

    test('prepare starts the replacement and closes only that account\'s unreadable finding', async () => {
      const h = deletedAccountHarness();
      const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
      expect(response.status).toBe(200);
      expect(h.db.rpc).toHaveBeenCalledWith('begin_connect_account_replacement', expect.objectContaining({
        p_user_id: 'user', p_account_id: 'acct_old', p_country: 'US',
      }));
      expect(h.findingUpdates).toHaveLength(1);
      expect(h.findingUpdates[0].patch).toEqual(expect.objectContaining({ resolved_at: expect.any(String) }));
      expect(h.findingUpdates[0].filters).toEqual(expect.arrayContaining([
        ['finding_type', 'stripe_account_unreadable'],
        ['user_id', 'user'],
        ['details->>accountId', 'acct_old'],
        ['resolved_at', null],
      ]));
    });

    test('replace-account swaps to a new account and keeps the ledger balance', async () => {
      const h = deletedAccountHarness();
      const response = await h.request();
      expect(response.status).toBe(200);
      expect(h.stripe.payouts.list).not.toHaveBeenCalled();
      expect(h.stripe.accounts.create).toHaveBeenCalledTimes(1);
      expect(h.profile.stripe_connect_account_id).toBe('acct_new');
      expect(h.profile.balance).toBe(123);
    });

    test('a denied account that account links also refuse still fails closed', async () => {
      const h = deletedAccountHarness();
      h.stripe.accountLinks.create.mockRejectedValue(deniedError('acct_old'));
      const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
      expect(response.status).toBe(503);
      expect((await response.json()).code).toBe('connect_account_unreachable');
      expect(h.db.rpc).not.toHaveBeenCalledWith('begin_connect_account_replacement', expect.anything());
      expect(h.findingUpdates).toHaveLength(0);
    });

    test('a broken platform key is still a platform outage', async () => {
      const h = deletedAccountHarness();
      h.stripe.balance.retrieve.mockRejectedValue({ type: 'StripeAuthenticationError', message: 'Expired API Key provided' });
      const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
      expect(response.status).toBe(503);
      expect(h.db.rpc).not.toHaveBeenCalledWith('begin_connect_account_replacement', expect.anything());
    });
  });

  test.each(['create-account-link', 'create-account-session'])(
    '/%s points the hunter to replacement instead of a platform outage',
    async route => {
      const h = closedAccountHarness();
      h.stripe.accounts.update = jest.fn(async () => { throw goneError('acct_old'); });
      h.stripe.accountLinks.create.mockRejectedValue(goneError('acct_old'));
      h.stripe.accountSessions = { create: jest.fn(async () => { throw goneError('acct_old'); }) };
      const response = await h.request({}, 'test-session', route);
      const body = await response.json();
      expect(response.status).toBe(409);
      expect(body).toMatchObject({ code: 'connect_account_missing', retryable: true });
      expect(body.error).toMatch(/Replace Stripe Account/);
    }
  );
});

describe('paging admins when the platform Stripe key is rejected', () => {
  const platformKeyError = {
    type: 'StripeAuthenticationError',
    message: "Invalid API Key provided: sk_live_*********Kbn0uX",
  };
  const accountDenied = {
    type: 'StripePermissionError',
    message: "The provided key 'sk_live_***' does not have access to account 'acct_old' (or that account does not exist). Application access may have been revoked.",
  };

  function pagingHarness(recentPage: boolean) {
    const h = replacementHarness();
    const from = h.db.from.getMockImplementation();
    h.db.from.mockImplementation((table: string) => {
      if (table !== 'admin_alert_deliveries') return from(table);
      const query: any = {
        select: () => query, eq: () => query, gte: () => query,
        limit: () => query,
        then: (resolve: any) => Promise.resolve({ data: recentPage ? [{ id: 1 }] : [], error: null }).then(resolve),
      };
      return query;
    });
    const pages = () => h.db.rpc.mock.calls.filter(([name]: [string]) => name === 'fn_notify_admins');
    return { ...h, pages };
  }

  test('a rejected platform key pages admins once and tells the hunter the truth', async () => {
    const h = pagingHarness(false);
    h.stripe.balance.retrieve.mockRejectedValue(platformKeyError);
    h.stripe.accounts.retrieve.mockRejectedValue({ type: 'StripeInvalidRequestError', message: "No such account: 'acct_old'." });
    const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: 'platform_unavailable', retryable: false });
    expect(h.pages()).toHaveLength(1);
    expect(h.pages()[0][1]).toMatchObject({
      p_type: 'connect_platform_unavailable', p_severity: 'critical',
      p_data: expect.objectContaining({ route: '/prepare-account-replacement', stripeErrorType: 'StripeAuthenticationError' }),
    });
  });

  test('the page never carries the Stripe message or key', async () => {
    const h = pagingHarness(false);
    h.stripe.balance.retrieve.mockRejectedValue(platformKeyError);
    h.stripe.accounts.retrieve.mockRejectedValue({ type: 'StripeInvalidRequestError', message: "No such account: 'acct_old'." });
    await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
    expect(JSON.stringify(h.pages()[0][1])).not.toMatch(/sk_live|Kbn0uX|Invalid API Key/);
  });

  test('a page was already sent recently, so no second page', async () => {
    const h = pagingHarness(true);
    h.stripe.balance.retrieve.mockRejectedValue(platformKeyError);
    h.stripe.accounts.retrieve.mockRejectedValue({ type: 'StripeInvalidRequestError', message: "No such account: 'acct_old'." });
    const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
    expect(response.status).toBe(503);
    expect(h.pages()).toHaveLength(0);
  });

  test('a denial scoped to the hunter account is not an outage: no page, no false promise', async () => {
    const h = pagingHarness(false);
    h.stripe.accounts.retrieve.mockRejectedValue(accountDenied);
    h.stripe.accountLinks.create.mockRejectedValue(accountDenied);
    const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
    const body = await response.json();
    expect(response.status).toBe(503);
    expect(body).toMatchObject({ code: 'connect_account_unreachable', retryable: true });
    expect(body.error).not.toMatch(/team has been notified/i);
    expect(h.pages()).toHaveLength(0);
  });

  test('a failure to page never changes the response', async () => {
    const h = pagingHarness(false);
    const rpc = h.db.rpc.getMockImplementation();
    h.db.rpc.mockImplementation(async (name: string, args: any) => {
      if (name === 'fn_notify_admins') throw new Error('database unavailable');
      return rpc(name, args);
    });
    h.stripe.balance.retrieve.mockRejectedValue(platformKeyError);
    h.stripe.accounts.retrieve.mockRejectedValue({ type: 'StripeInvalidRequestError', message: "No such account: 'acct_old'." });
    const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe('platform_unavailable');
  });

  test('recognises only permission errors that name one account', () => {
    expect(operations.isAccountScopedPermissionError(accountDenied)).toBe(true);
    expect(operations.isAccountScopedPermissionError(platformKeyError)).toBe(false);
    expect(operations.isAccountScopedPermissionError({ type: 'StripePermissionError', message: 'The provided key does not have the required permissions' })).toBe(false);
  });
});

describe('replacement blocker reasons', () => {
  const blockerMigration = fs.readFileSync(
    path.join(__dirname, '../../supabase/migrations/20261018220000_connect_replacement_blocker_reasons.sql'), 'utf8');

  test.each([
    ['funded_bounty', /bounty payment that has not finished releasing/],
    ['unsettled_withdrawal', /withdrawal that has not finished/],
    ['reconciliation_finding', /reviewing a payout discrepancy/],
    ['operation_in_progress', /still being processed/],
  ])('prepare explains a %s refusal', async (hint, copy) => {
    const h = replacementHarness();
    const rpc = h.db.rpc.getMockImplementation();
    h.db.rpc.mockImplementation(async (name: string, args: any) => name === 'begin_connect_account_replacement'
      ? { data: null, error: { message: 'blocked', hint } } : rpc(name, args));
    const response = await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement');
    const body = await response.json();
    expect(response.status).toBe(409);
    expect(body).toMatchObject({ code: 'replacement_blocked', reason: hint });
    expect(body.error).toMatch(copy);
  });

  test('an unknown refusal keeps the generic copy', async () => {
    const h = replacementHarness();
    const rpc = h.db.rpc.getMockImplementation();
    h.db.rpc.mockImplementation(async (name: string, args: any) => name === 'begin_connect_account_replacement'
      ? { data: null, error: { message: 'No existing payout account to replace' } } : rpc(name, args));
    const body = await (await h.request({ confirmed: true }, 'test-session', 'prepare-account-replacement')).json();
    expect(body.error).toMatch(/Replacement is blocked by a financial operation/);
    expect(body.reason).toBeUndefined();
  });

  test('bounty-matching findings no longer block replacement; every refusal is tagged', () => {
    expect(blockerMigration).toMatch(/finding_type NOT IN \(\s*'bounty_liquidity_no_candidates', 'bounty_location_not_geocoded', 'bounty_geocode_result'/);
    for (const hint of ['operation_in_progress', 'unsettled_withdrawal', 'funded_bounty', 'reconciliation_finding']) {
      expect(blockerMigration).toContain(`USING HINT = '${hint}'`);
    }
    expect(blockerMigration).toMatch(/REVOKE ALL ON FUNCTION public\.assert_connect_replacement_safe\(uuid, text\) FROM PUBLIC, anon, authenticated/);
  });
});

describe('replacement account-link callback URLs', () => {
  test.each([
    ['a deep-link scheme', 'bountyexpo-workspace://'],
    ['plain http', 'http://bountyfinder.app'],
    ['unset', undefined],
  ])('falls back to the HTTPS universal-link base when APP_URL is %s', async (_label, value) => {
    const h = replacementHarness();
    h.setAppUrl(value);
    expect((await h.request()).status).toBe(200);
    expect(h.stripe.accountLinks.create).toHaveBeenCalledWith(expect.objectContaining({
      refresh_url: 'https://bountyfinder.app/wallet/connect/refresh?replacementId=replacement',
      return_url: 'https://bountyfinder.app/wallet/connect/return',
    }));
  });

  test('a trailing slash on an HTTPS APP_URL does not double the path separator', async () => {
    const h = replacementHarness();
    h.setAppUrl('https://staging.example/');
    expect((await h.request()).status).toBe(200);
    expect(h.stripe.accountLinks.create).toHaveBeenCalledWith(expect.objectContaining({
      return_url: 'https://staging.example/wallet/connect/return',
    }));
  });
});
