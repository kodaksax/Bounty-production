// UX-10: the Support hub must show real values or nothing -- no hard-coded
// version/build/environment/"Operational"/555 number/wrong-domain email.

import * as fs from 'fs';
import * as path from 'path';

const from = jest.fn();
jest.mock('../../lib/supabase', () => ({
  supabase: { from: (...a: unknown[]) => from(...a), rpc: jest.fn() },
  isSupabaseConfigured: true,
}));

import { countOpenOpsAlerts } from '../../lib/admin/opsAlertsClient';
import { consoleInfoRows, opsAlertsRow, UNKNOWN } from '../../lib/admin/supportHub';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

describe('consoleInfoRows', () => {
  const byId = (rows: ReturnType<typeof consoleInfoRows>) =>
    Object.fromEntries(rows.map((r) => [r.id, r.value]));

  test('reports exactly what the running app gives it', () => {
    expect(
      byId(
        consoleInfoRows({
          version: '2.2.6',
          build: 412,
          environment: 'production',
          supabaseUrl: 'https://abcd1234wxyz.supabase.co',
        })
      )
    ).toEqual({
      version: '2.2.6',
      build: '412',
      environment: 'Production',
      backend: 'abcd1234wxyz',
    });
  });

  test('NEGATIVE: nothing known -> "Unknown", never a guessed default like 1.0.0 / Production', () => {
    const v = byId(consoleInfoRows({}));
    expect(v).toEqual({
      version: UNKNOWN,
      build: UNKNOWN,
      environment: UNKNOWN,
      backend: UNKNOWN,
    });
  });

  test('a literal "unknown" from the runtime is treated as unknown, not echoed as data', () => {
    expect(byId(consoleInfoRows({ version: 'unknown', environment: ' ' })).version).toBe(UNKNOWN);
    expect(byId(consoleInfoRows({ environment: ' ' })).environment).toBe(UNKNOWN);
  });

  test('staging is reported as staging (the environment is not assumed to be production)', () => {
    expect(byId(consoleInfoRows({ environment: 'staging' })).environment).toBe('Staging');
  });

  test('a malformed Supabase URL does not become a backend name', () => {
    expect(byId(consoleInfoRows({ supabaseUrl: 'not a url' })).backend).toBe(UNKNOWN);
  });
});

describe('opsAlertsRow', () => {
  test('N open', () => expect(opsAlertsRow({ kind: 'ok', count: 3 })).toEqual({ text: '3 open', tone: 'error' }));
  test('none open', () => expect(opsAlertsRow({ kind: 'ok', count: 0 })).toEqual({ text: 'None open', tone: 'ok' }));
  test('NEGATIVE: a failed read is "couldn\'t check", not 0 and not "Operational"', () => {
    const row = opsAlertsRow({ kind: 'error' });
    expect(row.text).toMatch(/couldn't check/i);
    expect(row.text).not.toMatch(/none|operational|0/i);
    expect(row.tone).toBe('warning');
  });
  test('loading is neither ok nor an alert count', () => {
    expect(opsAlertsRow({ kind: 'loading' }).text).toBe('Checking…');
  });
});

describe('countOpenOpsAlerts', () => {
  const chain = (result: unknown) => {
    const c: any = {};
    c.select = jest.fn().mockReturnValue(c);
    c.is = jest.fn().mockResolvedValue(result);
    return c;
  };

  test('counts alerts that are not resolved, with a head count (no rows fetched)', async () => {
    const c = chain({ count: 4, error: null });
    from.mockReturnValue(c);
    await expect(countOpenOpsAlerts()).resolves.toBe(4);
    expect(from).toHaveBeenCalledWith('ops_alerts');
    expect(c.select).toHaveBeenCalledWith('id', { count: 'exact', head: true });
    expect(c.is).toHaveBeenCalledWith('resolved_at', null);
  });

  test('NEGATIVE: a query error throws instead of returning 0', async () => {
    from.mockReturnValue(chain({ count: null, error: { message: 'permission denied' } }));
    await expect(countOpenOpsAlerts()).rejects.toThrow('permission denied');
  });

  test('NEGATIVE: a missing count throws instead of returning 0', async () => {
    from.mockReturnValue(chain({ count: null, error: null }));
    await expect(countOpenOpsAlerts()).rejects.toThrow();
  });
});

describe('no hard-coded status strings remain in the Support hub (UX-10 acceptance)', () => {
  // Strip comments so the explanation of what was removed does not trip the test.
  const code = (rel: string) =>
    read(rel).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '');
  const hub = code('app/admin/support/index.tsx');

  test.each([
    ['"Operational"', /Operational/],
    ['a hard-coded "Production"', />\s*Production\s*</],
    ['version 1.0.0', /1\.0\.0/],
    ['a 2024 build', /2024\./],
    ['a 555 phone number', /555/],
    ['tel: links', /tel:/],
    ['the bountyexpo.com domain', /bountyexpo\.com/],
    ['the invented status page', /status\./],
  ])('the hub has no %s', (_name, re) => {
    expect(hub).not.toMatch(re);
  });

  test('the contact address is the shared SUPPORT_EMAIL constant', () => {
    expect(hub).toMatch(/SUPPORT_EMAIL/);
    expect(read('lib/constants/support.ts')).toMatch(/support@bountyfinder\.app/);
  });

  test('the dead Quick Resources tiles and Emergency card are gone', () => {
    expect(hub).not.toMatch(/Admin Documentation|API Reference|Release Notes|Security Guidelines|Emergency/);
  });
});

describe('Help does not tell operators to move money from a read-only screen', () => {
  const help = read('app/admin/support/help.tsx');
  test('Transactions is described as read-only, never as a place to move money', () => {
    expect(help).not.toMatch(/use Transactions, Withdrawal Recovery or Disputes/);
    expect(help).not.toMatch(/settle that separately from the Transactions screen/);
    expect(help).toMatch(/Transactions is read-only/);
  });
});
