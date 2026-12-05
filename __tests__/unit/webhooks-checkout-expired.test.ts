/**
 * checkout.session.expired for website posts: runs the real
 * supabase/functions/webhooks/checkout-expired.ts against a fake table that
 * applies the update's filters, so "which rows change" is tested, not assumed.
 */
import * as fs from 'fs';
import * as path from 'path';
import { handleBountyCheckoutExpired } from '../../supabase/functions/webhooks/checkout-expired';

const PENDING = '11111111-1111-4111-8111-111111111111';
const USER = '22222222-2222-4222-8222-222222222222';
const SESSION = 'cs_test_a1B2c3';

type Row = {
  id: string;
  status: string;
  stripe_checkout_session_id: string | null;
  amount: number;
  supabase_user_id: string | null;
};

function fakeSupabase(rows: Row[], o: { error?: any } = {}) {
  const calls: any[] = [];
  const client = {
    from(table: string) {
      const q: any = { table, filters: [] as Array<(r: Row) => boolean>, payload: null, orExpr: null };
      const builder: any = {
        update(payload: any) {
          q.payload = payload;
          return builder;
        },
        eq(col: keyof Row, val: any) {
          q.filters.push((r: Row) => r[col] === val);
          return builder;
        },
        or(expr: string) {
          q.orExpr = expr;
          // Only the shape this module sends: col.is.null,col.eq.<value>
          const [a, b] = expr.split(',');
          const col = a.split('.')[0] as keyof Row;
          const value = b.split('.eq.')[1];
          q.filters.push((r: Row) => r[col] === null || r[col] === value);
          return builder;
        },
        select(cols: string) {
          calls.push(q);
          if (o.error) return Promise.resolve({ data: null, error: o.error });
          const hit = rows.filter((r) => q.filters.every((f: any) => f(r)));
          hit.forEach((r) => Object.assign(r, q.payload));
          const keep = cols.split(',').map((c) => c.trim()) as Array<keyof Row>;
          return Promise.resolve({
            data: hit.map((r) => Object.fromEntries(keep.map((k) => [k, r[k]]))),
            error: null,
          });
        },
      };
      return builder;
    },
  };
  return { client, calls };
}

const session = (over: Record<string, any> = {}) => ({
  id: SESSION,
  mode: 'setup',
  expires_at: 1_800_000_000,
  client_reference_id: PENDING,
  metadata: { flow_type: 'bounty_creation', pending_bounty_id: PENDING, customer_email: 'a@example.com' },
  ...over,
});

const openRow = (over: Partial<Row> = {}): Row => ({
  id: PENDING,
  status: 'pending_payment',
  stripe_checkout_session_id: SESSION,
  amount: 40,
  supabase_user_id: null,
  ...over,
});

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe('handleBountyCheckoutExpired', () => {
  it('marks an open website post expired and sends one personless event', async () => {
    const rows = [openRow()];
    const { client } = fakeSupabase(rows);
    const sendEvent = jest.fn();

    const outcome = await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent });

    expect(outcome).toBe('expired');
    expect(rows[0].status).toBe('expired');
    expect(sendEvent).toHaveBeenCalledTimes(1);
    const e = sendEvent.mock.calls[0][0];
    expect(e.event).toBe('web_checkout_expired');
    expect(e.distinct_id).toBe(PENDING);
    expect(e.timestamp).toBe(new Date(1_800_000_000 * 1000).toISOString());
    expect(e.properties).toEqual({
      pending_bounty_id: PENDING,
      checkout_mode: 'setup',
      amount: 40,
      signed_in: false,
      surface: 'web_checkout',
      source: 'webhooks',
      $process_person_profile: false,
    });
    // Ids, amounts and enums only: the email in metadata never leaves.
    expect(JSON.stringify(e)).not.toContain('example.com');
  });

  it('attributes a signed-in poster to their user id', async () => {
    const { client } = fakeSupabase([openRow({ supabase_user_id: USER })]);
    const sendEvent = jest.fn();
    await handleBountyCheckoutExpired({ supabase: client, session: session({ mode: 'payment' }), sendEvent });
    const e = sendEvent.mock.calls[0][0];
    expect(e.distinct_id).toBe(USER);
    expect(e.properties.signed_in).toBe(true);
    expect(e.properties.checkout_mode).toBe('payment');
    expect(e.properties.$process_person_profile).toBeUndefined();
  });

  it('expires a row whose session link was never written', async () => {
    const rows = [openRow({ stripe_checkout_session_id: null })];
    const { client } = fakeSupabase(rows);
    expect(await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent: jest.fn() })).toBe(
      'expired'
    );
    expect(rows[0].status).toBe('expired');
  });

  it.each(['paid', 'awaiting_sign_in', 'created', 'failed', 'expired'])(
    'never touches a %s row',
    async (status) => {
      const rows = [openRow({ status })];
      const { client } = fakeSupabase(rows);
      const sendEvent = jest.fn();
      const outcome = await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent });
      expect(outcome).toBe('unchanged');
      expect(rows[0].status).toBe(status);
      expect(sendEvent).not.toHaveBeenCalled();
    }
  );

  it("leaves a row linked to a different session alone", async () => {
    const rows = [openRow({ stripe_checkout_session_id: 'cs_test_other' })];
    const { client } = fakeSupabase(rows);
    expect(await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent: jest.fn() })).toBe(
      'unchanged'
    );
    expect(rows[0].status).toBe('pending_payment');
  });

  it('is a no-op on redelivery: no second write, no second event', async () => {
    const rows = [openRow()];
    const { client } = fakeSupabase(rows);
    const sendEvent = jest.fn();
    await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent });
    const again = await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent });
    expect(again).toBe('unchanged');
    expect(sendEvent).toHaveBeenCalledTimes(1);
  });

  it('sends the same event uuid for the same post, so PostHog dedupes a retry', async () => {
    const sendA = jest.fn();
    const sendB = jest.fn();
    await handleBountyCheckoutExpired({ supabase: fakeSupabase([openRow()]).client, session: session(), sendEvent: sendA });
    await handleBountyCheckoutExpired({ supabase: fakeSupabase([openRow()]).client, session: session(), sendEvent: sendB });
    expect(sendA.mock.calls[0][0].uuid).toBe(sendB.mock.calls[0][0].uuid);
  });

  it('ignores other flows without touching the database', async () => {
    const { client, calls } = fakeSupabase([openRow()]);
    const outcome = await handleBountyCheckoutExpired({
      supabase: client,
      session: session({ metadata: { flow_type: 'wallet_deposit' } }),
      sendEvent: jest.fn(),
    });
    expect(outcome).toBe('not_a_bounty');
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['no pending id', { metadata: { flow_type: 'bounty_creation' }, client_reference_id: null }],
    ['a pending id that is not a uuid', { metadata: { flow_type: 'bounty_creation', pending_bounty_id: 'x' } }],
    ['a session id that does not look like one', { id: 'cs_test_x,status.eq.created' }],
  ])('skips %s without a write', async (_label, over) => {
    const { client, calls } = fakeSupabase([openRow()]);
    const outcome = await handleBountyCheckoutExpired({ supabase: client, session: session(over), sendEvent: jest.fn() });
    expect(outcome).toBe('no_pending_id');
    expect(calls).toHaveLength(0);
  });

  it('falls back to client_reference_id', async () => {
    const rows = [openRow()];
    const { client } = fakeSupabase(rows);
    const outcome = await handleBountyCheckoutExpired({
      supabase: client,
      session: session({ metadata: { flow_type: 'bounty_creation' } }),
      sendEvent: jest.fn(),
    });
    expect(outcome).toBe('expired');
  });

  it('throws on a database error so Stripe retries', async () => {
    const { client } = fakeSupabase([openRow()], { error: { code: '57014', message: 'timeout' } });
    await expect(
      handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent: jest.fn() })
    ).rejects.toMatchObject({ code: '57014' });
  });

  it('still reports expired when analytics throws', async () => {
    const { client } = fakeSupabase([openRow()]);
    const sendEvent = jest.fn(() => {
      throw new Error('posthog down');
    });
    expect(await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent })).toBe('expired');
  });

  it('writes only the status and updated_at, guarded to the open row', async () => {
    const { client, calls } = fakeSupabase([openRow()]);
    await handleBountyCheckoutExpired({ supabase: client, session: session(), sendEvent: jest.fn() });
    expect(calls[0].table).toBe('pending_bounties');
    expect(Object.keys(calls[0].payload).sort()).toEqual(['status', 'updated_at']);
    expect(calls[0].orExpr).toBe(`stripe_checkout_session_id.is.null,stripe_checkout_session_id.eq.${SESSION}`);
  });
});

describe('webhooks/index.ts wiring (source contract)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../../supabase/functions/webhooks/index.ts'), 'utf8');

  it('routes checkout.session.expired to the handler', () => {
    const start = src.indexOf("case 'checkout.session.expired':");
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, src.indexOf('break;', start));
    expect(body).toContain('handleBountyCheckoutExpired(');
    expect(body).toContain('sendEvent: sendServerEvent');
  });

  it('is in the list scripts/stripe-dev.mjs checks endpoints for', () => {
    const dev = fs.readFileSync(path.join(__dirname, '../../scripts/stripe-dev.mjs'), 'utf8');
    expect(dev).toContain("'checkout.session.expired'");
  });
});
