// UX-08 / UX-14: the user page's one read and the People list's filters.
//
// Pinned here: a section the server could not read (or did not send) is
// "couldn't check", never zeros; earnings are null rather than a made-up sum
// when a release has no amount; deleted accounts are never folded into
// external; the warning notice outcome is described in plain words.

const rpc = jest.fn();
const invoke = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => rpc(...args),
    functions: { invoke: (...args: unknown[]) => invoke(...args) },
  },
  isSupabaseConfigured: true,
}));

import {
  defaultTab,
  deliveryText,
  idStateOf,
  parseDelivery,
  parsePayoutReadiness,
  parsePeople,
  parseUserOverview,
  peopleArgs,
  userOverviewClient,
} from '../../lib/admin/userOverviewClient';

const fullPerson = {
  id: 'u1',
  username: 'helper1',
  account_status: 'active',
  is_internal: false,
  class: 'external',
  roles: { admin: false, poster: false, helper: true },
  last_session_at: '2026-12-10T00:00:00Z',
  id_check: {
    stripe_identity_status: 'verified',
    id_verification_status: 'unverified',
    phone_verified: true,
    age_verified: true,
    email_confirmed: true,
    username: 'helper1',
    display_name: 'Helper One',
    avatar: 'a.png',
    about: 'hi',
  },
  restriction: { restricted: false },
};

beforeEach(() => {
  rpc.mockReset();
  invoke.mockReset();
});

describe('parseUserOverview', () => {
  test('a person with no profile is "not found", with whether auth still has them', () => {
    expect(parseUserOverview({ found: false, auth_account: true })).toEqual({ found: false, authAccount: true });
  });

  test('NEGATIVE: an unavailable or missing section is couldn\'t-check, never zeros', () => {
    const ov = parseUserOverview({
      found: true,
      person: fullPerson,
      trust: { unavailable: true, error: 'relation "reports" does not exist' },
      // helper, comms, money... not sent at all
    });
    if (!ov.found) throw new Error('expected found');
    expect(ov.trust).toEqual({ ok: false, error: 'relation "reports" does not exist' });
    expect(ov.helper.ok).toBe(false);
    expect(ov.money.ok).toBe(false);
    expect(ov.person.ok).toBe(true);
  });

  test('ID state and badge follow the app rule (Stripe Identity first)', () => {
    const ov = parseUserOverview({ found: true, person: fullPerson });
    if (!ov.found || !ov.person.ok) throw new Error('expected person');
    expect(ov.person.data.idCheck.idState).toBe('verified');
    // email + phone + id + age + complete profile = trusted, like the app.
    expect(ov.person.data.idCheck.verification).toBe('trusted');
    expect(ov.person.data.roles.helper).toBe(true);
  });

  test('deleted accounts keep their own class', () => {
    const ov = parseUserOverview({ found: true, person: { ...fullPerson, class: 'deleted' } });
    if (!ov.found || !ov.person.ok) throw new Error('expected person');
    expect(ov.person.data.personClass).toBe('deleted');
  });

  test('earnings: total is the sum the server sent; null when an amount is missing', () => {
    const ok = parseUserOverview({
      found: true,
      earnings: {
        total: 47.5,
        count: 2,
        missing_amounts: 0,
        releases: [
          { rail: 'v1', ref: 't1', bounty_id: 'b1', title: 'Walk dog', net: 23.75, fee: 1.25, at: '2026-12-01T00:00:00Z' },
          { rail: 'v1', ref: 't2', bounty_id: 'b2', title: 'Shop', net: 23.75, fee: 1.25, at: '2026-12-02T00:00:00Z' },
        ],
      },
    });
    if (!ok.found || !ok.earnings.ok) throw new Error('expected earnings');
    const sum = ok.earnings.data.releases.reduce((a, r) => a + (r.net ?? 0), 0);
    expect(ok.earnings.data.total).toBe(sum);

    const gap = parseUserOverview({ found: true, earnings: { total: null, count: 1, missing_amounts: 1, releases: [] } });
    if (!gap.found || !gap.earnings.ok) throw new Error('expected earnings');
    expect(gap.earnings.data.total).toBeNull();
  });

  test('warnings carry their delivery; Radar failure is its own state', () => {
    const ov = parseUserOverview({
      found: true,
      trust: {
        reports_against: { total: 1, open: 1, recent: [{ id: 'r1', about: 'profile', reason: 'spam', status: 'pending' }] },
        reports_filed: { total: 0, recent: [] },
        warnings: [
          { id: 'w1', violation_type: 'spam', created_at: '2026-12-01T00:00:00Z', delivery: { state: 'sent', seen: true, push_receipt: 'ok' } },
          { id: 'w2', violation_type: 'fraud', created_at: '2026-12-02T00:00:00Z', delivery: { state: 'missing' } },
        ],
        blocks: { by_them: [{ user_id: 'x' }], of_them: [{ user_id: 'y' }] },
        admin_actions: { total: 0, recent: [] },
      },
      risk: { risk_level: 'low', radar: { unavailable: true, error: 'permission denied' } },
    });
    if (!ov.found || !ov.trust.ok || !ov.risk.ok) throw new Error('expected sections');
    expect(ov.trust.data.warnings.map((w) => w.delivery?.state)).toEqual(['sent', 'missing']);
    expect(ov.trust.data.blocks.byThem).toHaveLength(1);
    expect(ov.trust.data.blocks.ofThem).toHaveLength(1);
    expect(ov.risk.data.radar.ok).toBe(false);
  });

  test('defaultTab: helper-only people open on As helper', () => {
    expect(defaultTab({ roles: { admin: false, poster: false, helper: true } })).toBe('helper');
    expect(defaultTab({ roles: { admin: false, poster: true, helper: true } })).toBe('poster');
    expect(defaultTab(null)).toBe('poster');
  });
});

describe('deliveryText', () => {
  test.each([
    [{ state: 'missing' }, 'Not sent: no notice was written', 'error'],
    [{ state: 'sent', push_receipt: 'ok', seen: true }, 'Delivered to their phone · seen in the app', 'success'],
    [{ state: 'sent', push_receipt: 'error', push_receipt_error: 'DeviceNotRegistered', email_fallback: 'sent' }, 'Sent, phone refused it (DeviceNotRegistered), email sent', 'warning'],
    [{ state: 'queued' }, 'Waiting to send', 'info'],
    [{ state: 'in_app_only' }, 'In the app only, no push or email', 'warning'],
  ])('%j', (raw, text, tone) => {
    expect(deliveryText(parseDelivery(raw))).toEqual({ text, tone });
  });

  test("NEGATIVE: no delivery object is couldn't-check, not delivered", () => {
    expect(deliveryText(null)).toEqual({ text: "Couldn't check delivery", tone: 'warning' });
  });
});

describe('People list', () => {
  test('peopleArgs: external by default, last active first, active days as an integer', () => {
    expect(peopleArgs({ role: 'helpers', activeDays: 30, idState: 'verified', page: 2, pageSize: 25 })).toEqual({
      p_search: null,
      p_status: 'all',
      p_role: 'helpers',
      p_active_days: 30,
      p_id_state: 'verified',
      p_class: 'external',
      p_sort: 'last_active',
      p_limit: 25,
      p_offset: 50,
    });
    expect(peopleArgs({ activeDays: null }).p_active_days).toBeNull();
  });

  test('parsePeople keeps the class and counts', () => {
    const { items, total } = parsePeople({
      total: 2,
      items: [
        { id: 'a', username: 'p', class: 'internal', is_internal: true, posted: 3, offers: 0, hires: 0, id_state: 'none' },
        { id: 'b', username: 'h', class: 'external', posted: 0, offers: 4, hires: 1, id_state: 'verified' },
      ],
    });
    expect(total).toBe(2);
    expect(items.map((i) => [i.personClass, i.posted, i.offers, i.idState])).toEqual([
      ['internal', 3, 0, 'none'],
      ['external', 0, 4, 'verified'],
    ]);
  });

  test('fetchPeople calls admin_people and reports hasMore from the total', async () => {
    rpc.mockResolvedValue({ data: { total: 30, items: [{ id: 'a', username: 'x' }] }, error: null });
    const page = await userOverviewClient.fetchPeople({ role: 'posters', page: 0, pageSize: 25 });
    expect(rpc).toHaveBeenCalledWith('admin_people', expect.objectContaining({ p_role: 'posters', p_limit: 25, p_offset: 0 }));
    expect(page.hasMore).toBe(true);
  });

  test('NEGATIVE: a non-admin gets a permission error, not an empty list', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'admin role required' } });
    await expect(userOverviewClient.fetchPeople({})).rejects.toThrow("You don't have permission");
  });

  test('idStateOf matches the app badge rule for ID', () => {
    expect(idStateOf('verified', null)).toBe('verified');
    expect(idStateOf(null, 'verified')).toBe('verified');
    expect(idStateOf('processing', null)).toBe('pending');
    expect(idStateOf('requires_input', null)).toBe('needs_input');
    expect(idStateOf('unstarted', 'rejected')).toBe('rejected');
    expect(idStateOf('unstarted', 'unverified')).toBe('none');
  });
});

describe('live payout readiness', () => {
  test('reads admin-profiles payoutReadiness', async () => {
    invoke.mockResolvedValue({
      data: { state: 'not_ready', payoutsEnabled: false, currentlyDue: ['external_account'], pastDue: [], disabledReason: 'requirements.past_due', bankAccounts: 0, cachedPayoutsEnabled: true },
      error: null,
    });
    const r = await userOverviewClient.fetchPayoutReadiness('u1');
    expect(invoke).toHaveBeenCalledWith('admin-profiles', { body: { action: 'payoutReadiness', id: 'u1' } });
    expect(r.state).toBe('not_ready');
    expect(r.currentlyDue).toEqual(['external_account']);
    expect(r.cachedPayoutsEnabled).toBe(true);
  });

  test("NEGATIVE: a failed call is 'unavailable' (couldn't check Stripe), never ready", async () => {
    invoke.mockResolvedValue({ data: null, error: { message: 'FunctionsHttpError' } });
    expect((await userOverviewClient.fetchPayoutReadiness('u1')).state).toBe('unavailable');
    invoke.mockRejectedValue(new Error('offline'));
    expect((await userOverviewClient.fetchPayoutReadiness('u1')).state).toBe('unavailable');
    expect(parsePayoutReadiness({ state: 'weird' }).state).toBe('unavailable');
  });
});
