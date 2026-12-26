import { readFileSync } from 'fs';
import { join } from 'path';
import {
  isRegisterThrottled,
  REGISTER_LIMIT,
  throttleAddress,
} from '../../supabase/functions/_shared/register-throttle';

const HOUR = 60 * 60_000;

/** Enough of the client to insert, count and delete rows of support_rate_events. */
function fakeAdmin(fail: { insert?: boolean; count?: boolean; throws?: boolean } = {}) {
  let rows: { id: number; bucket: string; created_at: string }[] = [];
  let clock = Date.parse('2026-12-25T12:00:00Z');
  let id = 0;
  const from = (table: string) => {
    expect(table).toBe('support_rate_events');
    if (fail.throws) throw new Error('Connection lost');
    let verb = 'select';
    const tests: ((r: (typeof rows)[number]) => boolean)[] = [];
    const query: any = {
      insert: ({ bucket }: { bucket: string }) => {
        verb = 'insert';
        if (!fail.insert) rows.push({ id: ++id, bucket, created_at: new Date(clock).toISOString() });
        return query;
      },
      delete: () => { verb = 'delete'; return query; },
      select: () => query,
      single: async () =>
        fail.insert ? { data: null, error: { message: 'no' } } : { data: { id }, error: null },
      eq: (c: 'id' | 'bucket', v: unknown) => { tests.push((r) => r[c] === v); return query; },
      gte: (c: 'created_at', v: string) => { tests.push((r) => r[c] >= v); return query; },
      lt: (c: 'created_at', v: string) => { tests.push((r) => r[c] < v); return query; },
      like: (c: 'bucket', v: string) => { tests.push((r) => r[c].startsWith(v.replace('%', ''))); return query; },
      then: (resolve: any) => {
        const hit = rows.filter((r) => tests.every((t) => t(r)));
        if (verb === 'delete') rows = rows.filter((r) => !hit.includes(r));
        return Promise.resolve(
          fail.count && verb === 'select' ? { count: null, error: { message: 'no' } } : { count: hit.length, error: null }
        ).then(resolve);
      },
    };
    return query;
  };
  return {
    admin: { from },
    rows: () => rows,
    add: (bucket: string) => rows.push({ id: ++id, bucket, created_at: new Date(clock).toISOString() }),
    wait: (ms: number) => { clock += ms; },
    now: () => clock,
  };
}

describe('sign-up throttle (#1177)', () => {
  let logged: jest.SpyInstance;
  beforeEach(() => { logged = jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => logged.mockRestore());

  const never = () => 1;

  it('lets the hour’s allowance through, refuses the next, and opens again an hour later', async () => {
    const f = fakeAdmin();
    const signUp = (ip = '203.0.113.7') => isRegisterThrottled(f.admin, ip, f.now, never);
    for (let i = 0; i < REGISTER_LIMIT.max; i++) expect(await signUp()).toBe(false);
    expect(await signUp()).toBe(true);
    // Refused tries are not counted, and other addresses are unaffected.
    expect(f.rows()).toHaveLength(REGISTER_LIMIT.max);
    expect(await signUp('198.51.100.4')).toBe(false);
    f.wait(HOUR + 1);
    expect(await signUp()).toBe(false);
  });

  it('never stores the address itself', async () => {
    const f = fakeAdmin();
    await isRegisterThrottled(f.admin, '203.0.113.7, 10.0.0.1', f.now, never);
    expect(f.rows()[0].bucket).toMatch(/^signup-ip:[0-9a-f]{32}$/);
  });

  it.each([{ insert: true }, { count: true }, { throws: true }])(
    'lets people sign up when the counter fails (%o)',
    async (fail) => {
      expect(await isRegisterThrottled(fakeAdmin(fail).admin, '203.0.113.7', Date.now, never)).toBe(false);
      expect(logged).toHaveBeenCalled();
    }
  );

  it('does not count callers whose address is missing as one person', async () => {
    const f = fakeAdmin();
    expect(await isRegisterThrottled(f.admin, null, f.now, never)).toBe(false);
    expect(f.rows()).toHaveLength(0);
  });

  it('clears its own day-old rows and leaves the support chat’s alone', async () => {
    const f = fakeAdmin();
    f.add('signup-ip:old');
    f.add('ip:support:msg');
    f.wait(25 * HOUR);
    await isRegisterThrottled(f.admin, '203.0.113.7', f.now, () => 0);
    expect(f.rows().map((r) => r.bucket)).toEqual(['ip:support:msg', expect.stringMatching(/^signup-ip:[0-9a-f]{32}$/)]);
  });

  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:db8:1:2'],
    ['2001:0DB8:0001:0002::1', '2001:db8:1:2'],
    ['2001:db8::1', '2001:db8:0:0'],
  ])('counts %s as %s', (ip, expected) => {
    expect(throttleAddress(ip)).toBe(expected);
  });

  it('is asked before the lookup that reveals whether an email has an account', () => {
    const source = readFileSync(join(__dirname, '../../supabase/functions/auth/index.ts'), 'utf8');
    const throttle = source.indexOf('await isRegisterThrottled(');
    expect(throttle).toBeGreaterThan(source.indexOf("'Password too short (min 6)'"));
    expect(throttle).toBeLessThan(source.indexOf(".eq('email', normalizedEmail)"));
  });
});
