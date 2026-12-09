// UX-01: the legacy ID queue gets a dashboard attention row with the right
// count, a failed read says "couldn't check" (never 0), and rejecting a legacy
// submission goes through the one RPC that notifies the user.

const rpc = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (...args: unknown[]) => rpc(...args),
    from: jest.fn(),
    functions: { invoke: jest.fn() },
    auth: { getSession: jest.fn() },
  },
  isSupabaseConfigured: true,
}));

import { adminDataClient } from '../../lib/admin/adminDataClient';
import {
  legacyIdAttention,
  parseLegacyIdQueueSummary,
  type LegacyIdQueueState,
} from '../../lib/admin/legacyIdQueue';

beforeEach(() => rpc.mockReset());

const ok = (pendingExternal: number): LegacyIdQueueState => ({
  kind: 'ok',
  summary: {
    pendingExternal,
    pendingInternal: 5,
    missingSelfieExternal: 11,
    oldestSubmittedAtExternal: null,
  },
});

describe('legacyIdAttention (the dashboard row)', () => {
  test('shows the external count: 12 people waiting -> 12', () => {
    expect(legacyIdAttention(ok(12))).toMatchObject({ id: 'legacy-id-queue', count: 12, tone: 'warning' });
  });

  test('internal accounts are never folded into the count', () => {
    // pendingInternal is 5 in the fixture; the row must still say 12.
    expect(legacyIdAttention(ok(12))?.count).toBe(12);
  });

  test('an empty queue shows no row', () => {
    expect(legacyIdAttention(ok(0))).toBeNull();
  });

  test('NEGATIVE: a failed read is "couldn\'t check", not 0 and not hidden', () => {
    const row = legacyIdAttention({ kind: 'error' });
    expect(row).not.toBeNull();
    expect(row?.text).toMatch(/couldn't check/i);
    expect(row?.id).toBe('legacy-id-queue-error');
  });

  test('still loading shows nothing (no false "0")', () => {
    expect(legacyIdAttention({ kind: 'loading' })).toBeNull();
  });
});

describe('parseLegacyIdQueueSummary', () => {
  test('maps the RPC jsonb', () => {
    expect(
      parseLegacyIdQueueSummary({
        pending_external: 12,
        pending_internal: 1,
        missing_selfie_external: 11,
        oldest_submitted_at_external: '2026-06-16T00:00:00Z',
      })
    ).toEqual({
      pendingExternal: 12,
      pendingInternal: 1,
      missingSelfieExternal: 11,
      oldestSubmittedAtExternal: '2026-06-16T00:00:00Z',
    });
  });

  test('null / garbage becomes zeros, which the caller only sees after a successful read', () => {
    expect(parseLegacyIdQueueSummary(null).pendingExternal).toBe(0);
    expect(parseLegacyIdQueueSummary({ pending_external: 'x' }).pendingExternal).toBe(0);
  });
});

describe('adminDataClient.fetchLegacyIdQueueSummary', () => {
  test('calls the admin RPC and parses it', async () => {
    rpc.mockResolvedValue({ data: { pending_external: 12 }, error: null });
    const s = await adminDataClient.fetchLegacyIdQueueSummary();
    expect(rpc).toHaveBeenCalledWith('admin_legacy_id_queue_summary');
    expect(s.pendingExternal).toBe(12);
  });

  test('NEGATIVE: an RPC error throws (so the dashboard shows "couldn\'t check", not 0)', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'admin role required', code: '42501' } });
    await expect(adminDataClient.fetchLegacyIdQueueSummary()).rejects.toThrow('admin role required');
  });
});

describe('adminDataClient.rejectLegacyIdSubmission', () => {
  test('goes through the one notifying RPC, not the old edge function', async () => {
    rpc.mockResolvedValue({ data: { idempotent: false, status: 'rejected' }, error: null });
    const r = await adminDataClient.rejectLegacyIdSubmission('user-1', '  stale  ');
    expect(rpc).toHaveBeenCalledWith('admin_reject_legacy_id_submission', {
      p_user_id: 'user-1',
      p_notes: 'stale',
    });
    expect(r).toEqual({ idempotent: false });
  });

  test('an already-rejected row reports idempotent', async () => {
    rpc.mockResolvedValue({ data: { idempotent: true }, error: null });
    expect((await adminDataClient.rejectLegacyIdSubmission('user-1')).idempotent).toBe(true);
  });

  test('NEGATIVE: not admin -> a permission message, no raw database text', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'admin role required' } });
    await expect(adminDataClient.rejectLegacyIdSubmission('user-1')).rejects.toThrow(
      "You don't have permission"
    );
  });

  test('NEGATIVE: not a pending legacy row (verified / live Stripe session) -> says to refresh', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: '55000', message: 'Not a pending legacy ID submission' } });
    await expect(adminDataClient.rejectLegacyIdSubmission('user-1')).rejects.toThrow('Refresh the queue');
  });

  test('NEGATIVE: any other failure is generic and keeps the raw error out of the UI', async () => {
    rpc.mockResolvedValue({ data: null, error: { code: 'XX000', message: 'relation "x" does not exist' } });
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(adminDataClient.rejectLegacyIdSubmission('user-1')).rejects.toThrow(
      "We couldn't reject this submission"
    );
    consoleError.mockRestore();
  });
});
