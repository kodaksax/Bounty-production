import fs from 'fs';
import path from 'path';
import { REQUEST_TIMEOUT_MS, SLOW_RUN_MS, slowRunDetails } from '../../supabase/functions/_shared/run-duration';
import { findingSubject } from '../../supabase/functions/reconciliation/reconciliation-logic';

describe('slowRunDetails (#1231)', () => {
  it('warns from 60% of the 150 s limit', () => {
    expect(REQUEST_TIMEOUT_MS).toBe(150_000);
    expect(SLOW_RUN_MS).toBe(90_000);
    expect(slowRunDetails('reconciliation', 89_999, 40)).toBeNull();
    expect(slowRunDetails('reconciliation', 90_000, 40)).toMatchObject({
      stage: 'run_near_time_limit',
      job: 'reconciliation',
      durationMs: 90_000,
      limitMs: 150_000,
      accountsChecked: 40,
    });
  });

  it('stays quiet when the duration is not a number', () => {
    expect(slowRunDetails('reconciliation', NaN, 0)).toBeNull();
  });

  it('is filed under a type that keeps one open row, however often it repeats', () => {
    const details = slowRunDetails('reconciliation', 120_000, 40)!;
    expect(findingSubject('invariant_sweep_failed', details)).toBe('invariant_sweep_failed');
  });
});

describe('both scheduled runs report it', () => {
  const read = (fn: string) =>
    fs.readFileSync(path.join(__dirname, '../../supabase/functions', fn, 'index.ts'), 'utf8');

  it('reconciliation adds it before the findings are saved', () => {
    const src = read('reconciliation');
    const measured = src.indexOf("slowRunDetails('reconciliation'");
    expect(measured).toBeGreaterThan(src.indexOf('await findStrandedMoney('));
    expect(measured).toBeLessThan(src.indexOf("'record_reconciliation_findings'"));
  });

  it('the balance sync records it once the sweep is over', () => {
    const src = read('admin-withdrawals');
    const measured = src.indexOf("slowRunDetails('run_stripe_balance_sync'");
    expect(measured).toBeGreaterThan(src.indexOf('await comparePlatformBalance(stripe, supabase)'));
    expect(src.slice(measured, measured + 700)).toContain("p_finding_type: 'invariant_sweep_failed'");
  });
});
