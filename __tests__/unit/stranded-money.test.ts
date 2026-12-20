/**
 * Money that stopped moving (#1164, #1163): what reconciliation confirms by
 * itself, and what it only reports. The confirming half writes to payment
 * rows, so most of this is about when it must not.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  findStrandedMoney,
  judgeRelease,
  REFUND_STALE_AFTER_HOURS,
  RELEASE_CONFIRM_AFTER_MINUTES,
} from '../../supabase/functions/reconciliation/stranded-money';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const HOUR = 60 * 60 * 1000;
const ago = (hours: number) => new Date(NOW - hours * HOUR).toISOString();
const JOB = 'job-1';

type Call = { table: string; op: string; args: unknown[] }[];

/** A PostgREST stand-in that records the filters and answers per table and verb. */
function fakeDb(answers: { select?: Record<string, any>; update?: Record<string, any>; rpc?: any }) {
  const writes: { table: string; patch: any; where: Record<string, unknown> }[] = [];
  const calls: Call = [];
  const from = (table: string) => {
    let verb = 'select';
    const write = { table, patch: null as any, where: {} as Record<string, unknown> };
    const builder: any = {};
    for (const op of ['select', 'not', 'lt', 'order', 'limit']) {
      builder[op] = (...args: unknown[]) => {
        calls.push({ table, op, args } as never);
        return builder;
      };
    }
    builder.eq = (col: string, value: unknown) => {
      calls.push({ table, op: 'eq', args: [col, value] } as never);
      write.where[col] = value;
      return builder;
    };
    builder.update = (patch: any) => {
      verb = 'update';
      write.patch = patch;
      writes.push(write);
      return builder;
    };
    builder.then = (ok: any, bad: any) => {
      const status = write.where.status as string;
      const answer = verb === 'update' ? answers.update?.[table] ?? { data: [{ id: 'x' }] } : answers.select?.[`${table}:${status}`];
      return Promise.resolve({ data: null, error: null, ...(answer ?? {}) }).then(ok, bad);
    };
    return builder;
  };
  return { db: { from, rpc: jest.fn(async () => ({ data: [], error: null, ...(answers.rpc ?? {}) })) }, writes, calls: calls as any[] };
}

const release = (over: Record<string, unknown> = {}) => ({
  id: 'pay-1', bounty_id: JOB, hunter_id: 'helper', amount: '40.00', platform_fee_amount: '3.20', stripe_transfer_id: 'tr_1', updated_at: ago(30), ...over,
});
const transfer = (over: Record<string, unknown> = {}) => ({ id: 'tr_1', amount: 3680, reversed: false, amount_reversed: 0, metadata: { bounty_id: JOB }, ...over });
const stripeWith = (retrieve: () => Promise<any>) => ({ transfers: { retrieve: jest.fn(retrieve) } });
const waitingRelease = (rows = [release()]) => ({ select: { 'bounty_payments:release_pending': { data: rows } } });

beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => jest.restoreAllMocks());

describe('a card release whose event never arrived', () => {
  it('is confirmed when Stripe shows the transfer, exactly as the webhook would', async () => {
    const { db, writes, calls } = fakeDb(waitingRelease());
    const result = await findStrandedMoney(db, stripeWith(async () => transfer()), NOW);

    expect(writes).toEqual([
      {
        table: 'bounty_payments',
        patch: { status: 'released', updated_at: new Date(NOW).toISOString() },
        where: { id: 'pay-1', status: 'release_pending', stripe_transfer_id: 'tr_1' },
      },
      {
        table: 'bounties',
        patch: { status: 'completed', completed_at: new Date(NOW).toISOString() },
        where: { id: JOB, status: 'in_progress' },
      },
    ]);
    expect(result).toMatchObject({ confirmed: 1, waiting: 0, compared: 1 });
    expect(result.findings).toMatchObject([
      { findingType: 'card_release_confirmed_from_stripe', severity: 'INFO', userId: 'helper', details: { bountyId: JOB, transferId: 'tr_1', waitingHours: 30 } },
    ]);
    // Leaves the event its normal time to arrive.
    expect(calls.find(c => c.op === 'lt')?.args).toEqual(['updated_at', new Date(NOW - RELEASE_CONFIRM_AFTER_MINUTES * 60_000).toISOString()]);
  });

  it('does nothing more when the webhook got there first', async () => {
    const { db, writes } = fakeDb({ ...waitingRelease(), update: { bounty_payments: { data: [] } } });
    const result = await findStrandedMoney(db, stripeWith(async () => transfer()), NOW);
    expect(writes.map(w => w.table)).toEqual(['bounty_payments']);
    expect(result).toMatchObject({ confirmed: 0, findings: [] });
  });

  it.each([
    ['pulled back', transfer({ reversed: true }), 'reversed'],
    ['partly pulled back', transfer({ amount_reversed: 100 }), 'reversed'],
    ['for another job', transfer({ metadata: { bounty_id: 'job-2' } }), 'other_job'],
    ['with no job on it', transfer({ metadata: {} }), 'other_job'],
    ['for a different amount', transfer({ amount: 4000 }), 'wrong_amount'],
  ])('is never confirmed when the transfer is %s: a person is told instead', async (_name, t, problem) => {
    const { db, writes } = fakeDb(waitingRelease());
    const result = await findStrandedMoney(db, stripeWith(async () => t), NOW);
    expect(writes).toEqual([]);
    expect(result).toMatchObject({ confirmed: 0, waiting: 1 });
    expect(result.findings).toMatchObject([{ findingType: 'card_release_unconfirmed', severity: 'CRITICAL', details: { problem, transferId: 'tr_1' } }]);
  });

  it('a transfer Stripe does not know is a finding; Stripe being down is not', async () => {
    const missing = fakeDb(waitingRelease());
    const a = await findStrandedMoney(missing.db, stripeWith(async () => { throw Object.assign(new Error('No such transfer'), { code: 'resource_missing' }); }), NOW);
    expect(a.findings).toMatchObject([{ findingType: 'card_release_unconfirmed', details: { problem: 'missing' } }]);

    const down = fakeDb(waitingRelease());
    const b = await findStrandedMoney(down.db, stripeWith(async () => { throw new Error('ETIMEDOUT'); }), NOW);
    expect(b.findings).toEqual([]);
    expect([...missing.writes, ...down.writes]).toEqual([]);
  });

  it('one bad transfer does not stop the next', async () => {
    const { db } = fakeDb(waitingRelease([release({ stripe_transfer_id: 'tr_bad' }), release({ id: 'pay-2' })]));
    const result = await findStrandedMoney(db, { transfers: { retrieve: jest.fn(async (id: string) => (id === 'tr_bad' ? transfer({ id, reversed: true }) : transfer())) } }, NOW);
    expect(result.findings.map(f => f.findingType)).toEqual(['card_release_unconfirmed', 'card_release_confirmed_from_stripe']);
  });

  it('reads the fee the row recorded, including none', () => {
    expect(judgeRelease({ bounty_id: JOB, amount: 40, platform_fee_amount: 3.2 }, transfer())).toEqual({ ok: true });
    expect(judgeRelease({ bounty_id: JOB, amount: '19.99', platform_fee_amount: null }, transfer({ amount: 1999 }))).toEqual({ ok: true });
  });
});

it('a refund still pending after three days is reported, not changed', async () => {
  const { db, writes } = fakeDb({ select: { 'bounty_payments:refund_pending': { data: [{ bounty_id: JOB, poster_id: 'poster', amount: 15, updated_at: ago(100) }] } } });
  const result = await findStrandedMoney(db, stripeWith(async () => transfer()), NOW);
  expect(writes).toEqual([]);
  expect(result).toMatchObject({ waiting: 1, findings: [{ findingType: 'refund_not_recorded', severity: 'WARNING', userId: 'poster', details: { waitingHours: 100 } }] });
  expect(REFUND_STALE_AFTER_HOURS).toBe(72);
});

describe('money on a finished job', () => {
  const held = (over: Record<string, unknown>) => ({ bounty_id: JOB, title: 'Move a couch', status: 'archived', amount: 40, reason: 'wallet_escrow_held', poster_id: 'poster', helper_id: 'helper', is_internal: false, closed_at: ago(48), ...over });

  it('somebody who finished a job and was not paid is the urgent one', async () => {
    const { db, writes } = fakeDb({ rpc: { data: [held({ status: 'completed' }), held({ status: 'cancelled' }), held({})] } });
    const result = await findStrandedMoney(db, stripeWith(async () => transfer()), NOW);
    expect(result.findings.map(f => [f.severity, f.userId])).toEqual([['CRITICAL', 'helper'], ['WARNING', 'poster'], ['WARNING', 'poster']]);
    expect(String(result.findings[0].details.note)).toContain('has not been paid');
    expect(result.waiting).toBe(3);
    expect(writes).toEqual([]);
  });

  it('our own test jobs are listed without asking for attention', async () => {
    const { db } = fakeDb({ rpc: { data: [held({ status: 'completed', is_internal: true })] } });
    expect(await findStrandedMoney(db, stripeWith(async () => transfer()), NOW)).toMatchObject({ waiting: 0, findings: [{ severity: 'INFO' }] });
  });
});

it('a check that fails is itself reported, and the others still run', async () => {
  const { db } = fakeDb({ select: { 'bounty_payments:release_pending': { error: { message: 'timeout' } } }, rpc: { data: null, error: { message: 'function missing' } } });
  const result = await findStrandedMoney(db, stripeWith(async () => transfer()), NOW);
  expect(result.findings).toMatchObject([
    { findingType: 'invariant_sweep_failed', details: { check: 'stranded money: card releases', error: 'timeout' } },
    { findingType: 'invariant_sweep_failed', details: { check: 'stranded money: closed jobs', error: 'function missing' } },
  ]);
});

describe('how it is wired', () => {
  const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');
  const index = read('supabase/functions/reconciliation/index.ts');
  const webhooks = read('supabase/functions/webhooks/index.ts');
  const module_ = read('supabase/functions/reconciliation/stranded-money.ts');
  const migration = read('supabase/migrations/20261216130000_stranded_money_findings.sql');

  it('runs in the existing 15-minute job, before its findings are saved', () => {
    expect(index.indexOf('await findStrandedMoney(supabase, stripe)')).toBeGreaterThan(0);
    expect(index.indexOf('await findStrandedMoney(supabase, stripe)')).toBeLessThan(index.indexOf("'record_reconciliation_findings'"));
  });

  it('never creates, moves or returns money', () => {
    expect(module_).not.toMatch(/\.(create|createReversal|cancel|capture)\(/);
    expect(module_).not.toMatch(/stripe\.(refunds|paymentIntents|payouts|charges)/);
  });

  it('completes a job with the same write the webhook uses', () => {
    const write = /\.update\(\{ status: 'completed', completed_at: [^}]+\}\)\s*\.eq\('id', [^)]+\)\s*\.eq\('status', 'in_progress'\)/;
    expect(webhooks).toMatch(write);
    expect(module_).toMatch(write);
  });

  it('every finding has one open row per job or transfer, and a title an admin can read', () => {
    const titles = read('lib/admin/reconciliationFindingsClient.ts');
    for (const type of new Set([...module_.matchAll(/findingType: '(\w+)'/g)].map(m => m[1]))) {
      expect(migration).toContain(`WHEN '${type}'`);
      if (type !== 'invariant_sweep_failed') expect(titles).toContain(`${type}: `);
    }
  });
});
