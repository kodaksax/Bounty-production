/**
 * lib/services/call-service.ts. The RPC argument names are pinned here on
 * purpose: PostgREST resolves a function by its exact named parameters, so
 * one wrong key is a 404 that a permissive mock would hide.
 */
const mockRpc = jest.fn();
const mockCapture = jest.fn();
jest.mock('lib/supabase', () => ({
  supabase: { rpc: (...args: unknown[]) => mockRpc(...args) },
}));
jest.mock('lib/posthog', () => ({ capture: (...args: unknown[]) => mockCapture(...args) }));

import * as fs from 'fs';
import * as path from 'path';
import { callService } from '../../../lib/services/call-service';

const MIGRATION = fs.readFileSync(
  path.join(__dirname, '../../../supabase/migrations/20261201120000_poster_hunter_calls.sql'),
  'utf8'
);

beforeEach(() => {
  mockRpc.mockReset();
  mockCapture.mockReset();
});

describe('RPCs: names and argument keys match the migration', () => {
  it.each([
    ['rpc_call_availability', () => callService.getAvailability('b', 'o'), { p_bounty_id: 'b', p_other_user_id: 'o' }, 'p_bounty_id uuid, p_other_user_id uuid'],
    ['rpc_set_calls_enabled', () => callService.setCallsEnabled(false), { p_enabled: false }, 'p_enabled boolean'],
    [
      'rpc_call_reveal_number',
      () => callService.revealNumber({ bountyId: 'b', otherUserId: 'o', entryPoint: 'job_page' }),
      { p_bounty_id: 'b', p_other_user_id: 'o', p_entry_point: 'job_page' },
      'p_bounty_id uuid, p_other_user_id uuid, p_entry_point text',
    ],
  ])('%s', async (name, call, args, signature) => {
    mockRpc.mockResolvedValue({ data: { allowed: true }, error: null });
    await call();
    expect(mockRpc).toHaveBeenCalledWith(name, args);
    expect(MIGRATION).toContain(`FUNCTION public.${name}(${signature})`);
  });

  it('rpc_my_call_number takes no arguments', async () => {
    mockRpc.mockResolvedValue({ data: { has_phone: false }, error: null });
    await callService.getMyNumber();
    expect(mockRpc).toHaveBeenCalledWith('rpc_my_call_number');
    expect(MIGRATION).toContain('FUNCTION public.rpc_my_call_number()');
  });

  it('maps availability and my number', async () => {
    mockRpc.mockResolvedValueOnce({ data: { allowed: false, reason: 'caller_no_phone', caller_role: 'hunter' }, error: null });
    await expect(callService.getAvailability('b', 'o')).resolves.toEqual({ allowed: false, reason: 'caller_no_phone', callerRole: 'hunter' });
    mockRpc.mockResolvedValueOnce({ data: { has_phone: true, last4: '0101', calls_enabled: true }, error: null });
    await expect(callService.getMyNumber()).resolves.toEqual({ hasPhone: true, last4: '0101', callsEnabled: true });
  });
});

describe('revealNumber', () => {
  const input = { bountyId: 'b', otherUserId: 'o', entryPoint: 'thread_header' as const };

  it('returns the number and tracks the reveal without it', async () => {
    mockRpc.mockResolvedValue({ data: { ok: true, phone: '+12025550102', caller_role: 'poster' }, error: null });
    await expect(callService.revealNumber(input)).resolves.toEqual({ ok: true, phone: '+12025550102' });
    expect(mockCapture).toHaveBeenCalledWith('call_number_revealed', { bounty_id: 'b', caller_role: 'poster', call_entry_point: 'thread_header' });
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain('555');
  });

  it('passes a refusal through', async () => {
    mockRpc.mockResolvedValue({ data: { ok: false, reason: 'not_funded' }, error: null });
    await expect(callService.revealNumber(input)).resolves.toEqual({ ok: false, reason: 'not_funded' });
    expect(mockCapture).toHaveBeenCalledWith('call_start_refused', expect.objectContaining({ call_refused_reason: 'not_funded' }));
  });

  it('an ok without a number is not a success', async () => {
    mockRpc.mockResolvedValue({ data: { ok: true, phone: '' }, error: null });
    await expect(callService.revealNumber(input)).resolves.toEqual({ ok: false, reason: 'unknown' });
  });

  it('an RPC error or a throw is a refusal, never a throw', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });
    await expect(callService.revealNumber(input)).resolves.toEqual({ ok: false, reason: 'network' });
    mockRpc.mockRejectedValueOnce(new Error('offline'));
    await expect(callService.revealNumber(input)).resolves.toEqual({ ok: false, reason: 'network' });
  });
});

describe('dial', () => {
  // jest.setup's react-native mock has no Linking; the service reads it at call time.
  const rn = require('react-native');
  const openURL = jest.fn();
  beforeAll(() => {
    rn.Linking = { ...(rn.Linking ?? {}), openURL };
  });

  it('opens the phone app on the number', async () => {
    openURL.mockResolvedValueOnce(true);
    await expect(callService.dial('+1 (202) 555-0199')).resolves.toBe(true);
    expect(openURL).toHaveBeenCalledWith('tel:+12025550199');
  });

  it('reports a device that cannot place calls', async () => {
    openURL.mockRejectedValueOnce(new Error('no handler'));
    await expect(callService.dial('+12025550199')).resolves.toBe(false);
  });
});
