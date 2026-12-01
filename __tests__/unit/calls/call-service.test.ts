/**
 * lib/services/call-service.ts. The RPC argument names are pinned here on
 * purpose: PostgREST resolves a function by its exact named parameters, so
 * one wrong key is a 404 that a permissive mock would hide.
 */
const mockRpc = jest.fn();
const mockGetSession = jest.fn();
const mockRefresh = jest.fn();
jest.mock('lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => mockRpc(...args),
    auth: { getSession: () => mockGetSession(), refreshSession: () => mockRefresh() },
  },
  supabaseEnv: { url: 'https://example.supabase.co/' },
}));
jest.mock('../../../lib/services/stripe-internal', () => ({ getSupabaseAnonKey: () => 'anon-key' }));

import * as fs from 'fs';
import * as path from 'path';
import { callService } from '../../../lib/services/call-service';

const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../../supabase/migrations/20261201120000_poster_hunter_calls.sql'),
  'utf8'
);

function fetchReturning(status: number, body: unknown) {
  return jest.fn().mockResolvedValue({ status, ok: status < 300, text: async () => JSON.stringify(body) });
}

beforeEach(() => {
  mockRpc.mockReset();
  mockGetSession.mockResolvedValue({ data: { session: { access_token: 'tok' } } });
  mockRefresh.mockResolvedValue({ data: { session: { access_token: 'tok2' } } });
});

describe('RPCs: names and argument keys match the migration', () => {
  it.each([
    ['rpc_call_availability', () => callService.getAvailability('b', 'o'), { p_bounty_id: 'b', p_other_user_id: 'o' }, 'p_bounty_id uuid, p_other_user_id uuid'],
    ['rpc_set_calls_enabled', () => callService.setCallsEnabled(false), { p_enabled: false }, 'p_enabled boolean'],
  ])('%s', async (name, call, args, signature) => {
    mockRpc.mockResolvedValue({ data: { allowed: true }, error: null });
    await call();
    expect(mockRpc).toHaveBeenCalledWith(name, args);
    expect(MIGRATION).toContain(`FUNCTION public.${name}(${signature})`);
  });

  it.each(['rpc_my_call_number', 'rpc_remove_call_number'])('%s takes no arguments', async (name) => {
    mockRpc.mockResolvedValue({ data: { has_phone: false }, error: null });
    await (name === 'rpc_my_call_number' ? callService.getMyNumber() : callService.removeMyNumber());
    expect(mockRpc).toHaveBeenCalledWith(name);
    expect(MIGRATION).toContain(`FUNCTION public.${name}()`);
  });

  it('maps availability and my number', async () => {
    mockRpc.mockResolvedValueOnce({ data: { allowed: false, reason: 'caller_no_phone', caller_role: 'hunter' }, error: null });
    await expect(callService.getAvailability('b', 'o')).resolves.toEqual({ allowed: false, reason: 'caller_no_phone', callerRole: 'hunter' });
    mockRpc.mockResolvedValueOnce({ data: { has_phone: true, last4: '0101', calls_enabled: true }, error: null });
    await expect(callService.getMyNumber()).resolves.toEqual({ hasPhone: true, last4: '0101', callsEnabled: true });
  });
});

describe('the calls edge function', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('starts a call with the bearer token and returns the Bounty number', async () => {
    global.fetch = fetchReturning(200, { ok: true, sessionId: 's1', dialNumber: '+12025550199' }) as any;
    const res = await callService.startCall({ bountyId: 'b', recipientId: 'r', entryPoint: 'thread_header' });
    expect(res).toEqual({ ok: true, sessionId: 's1', dialNumber: '+12025550199' });
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('https://example.supabase.co/functions/v1/calls');
    expect(init.headers.Authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({ action: 'start', bountyId: 'b', recipientId: 'r', entryPoint: 'thread_header' });
  });

  it('passes a refusal through', async () => {
    global.fetch = fetchReturning(200, { ok: false, reason: 'recipient_no_phone' }) as any;
    await expect(callService.startCall({ bountyId: 'b', recipientId: 'r', entryPoint: 'job_page' })).resolves.toEqual({ ok: false, reason: 'recipient_no_phone' });
  });

  it('retries once with a fresh token after a 401', async () => {
    const f = jest.fn()
      .mockResolvedValueOnce({ status: 401, ok: false, text: async () => '{"ok":false,"reason":"not_signed_in"}' })
      .mockResolvedValueOnce({ status: 200, ok: true, text: async () => '{"ok":true}' });
    global.fetch = f as any;
    await expect(callService.cancelCall('s1')).resolves.toEqual({ ok: true, reason: undefined });
    expect(f.mock.calls[1][1].headers.Authorization).toBe('Bearer tok2');
  });

  it('a network failure is a refusal, never a throw', async () => {
    global.fetch = jest.fn().mockRejectedValue(new Error('offline')) as any;
    await expect(callService.startCall({ bountyId: 'b', recipientId: 'r', entryPoint: 'job_page' })).resolves.toEqual({ ok: false, reason: 'network' });
  });

  it('verifies a phone in two steps', async () => {
    global.fetch = fetchReturning(200, { ok: true }) as any;
    await callService.sendPhoneCode('(202) 555-0101');
    expect(JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body)).toEqual({ action: 'phone_start', phone: '(202) 555-0101' });
    global.fetch = fetchReturning(200, { ok: true, number: { has_phone: true, last4: '0101', calls_enabled: true } }) as any;
    await expect(callService.confirmPhoneCode('(202) 555-0101', '123456')).resolves.toEqual({
      ok: true,
      number: { hasPhone: true, last4: '0101', callsEnabled: true },
    });
  });
});

describe('dial', () => {
  // jest.setup's react-native mock has no Linking; the service reads it at call time.
  const rn = require('react-native');
  const openURL = jest.fn();
  beforeAll(() => {
    rn.Linking = { ...(rn.Linking ?? {}), openURL };
  });

  it('opens the phone app on the Bounty number', async () => {
    openURL.mockResolvedValueOnce(true);
    await expect(callService.dial('+1 (202) 555-0199')).resolves.toBe(true);
    expect(openURL).toHaveBeenCalledWith('tel:+12025550199');
  });

  it('reports a device that cannot place calls', async () => {
    openURL.mockRejectedValueOnce(new Error('no handler'));
    await expect(callService.dial('+12025550199')).resolves.toBe(false);
  });
});
