const rpc = jest.fn();
jest.mock('../../lib/supabase', () => ({ supabase: { rpc: (...args: unknown[]) => rpc(...args) } }));

// eslint-disable-next-line import/first
import {
  clientErrorsClient,
  isActive,
  mapClientErrorGroup,
  normalizePriority,
} from '../../lib/admin/clientErrorsClient';

describe('clientErrorsClient', () => {
  beforeEach(() => rpc.mockReset());

  it('maps summary rows and coerces numeric strings', async () => {
    rpc.mockResolvedValueOnce({
      data: [
        {
          fingerprint: 'outcome_unknown|payment|wallet.deposit',
          code: 'outcome_unknown',
          category: 'payment',
          priority: 'P0',
          severity: 'critical',
          workflow: 'payment',
          operation: 'wallet.deposit',
          outcome: 'unknown',
          occurrences: '7',
          occurrences_24h: '2',
          affected_users: '3',
          first_seen: '2026-12-01T00:00:00Z',
          last_seen: '2026-12-04T00:00:00Z',
          last_correlation_id: 'payment_abc',
          triage_status: 'open',
          regressed: false,
        },
      ],
      error: null,
    });
    const [group] = await clientErrorsClient.fetchSummary(24);
    expect(rpc).toHaveBeenCalledWith('admin_client_error_summary', { p_hours: 24 });
    expect(group).toMatchObject({ priority: 'P0', occurrences: 7, occurrences24h: 2, affectedUsers: 3, outcome: 'unknown' });
  });

  it('throws when the RPC fails instead of showing an empty, healthy list', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'forbidden' } });
    await expect(clientErrorsClient.fetchSummary()).rejects.toThrow(/forbidden/);
  });

  it('never escalates an unknown priority', () => {
    expect(normalizePriority('P9')).toBe('P3');
    expect(normalizePriority(undefined)).toBe('P3');
    expect(mapClientErrorGroup({ triage_status: 'weird' }).triageStatus).toBe('open');
  });

  it('treats open, investigating and regressed failures as needing attention', () => {
    expect(isActive({ triageStatus: 'open', regressed: false })).toBe(true);
    expect(isActive({ triageStatus: 'investigating', regressed: false })).toBe(true);
    expect(isActive({ triageStatus: 'resolved', regressed: true })).toBe(true);
    expect(isActive({ triageStatus: 'resolved', regressed: false })).toBe(false);
    expect(isActive({ triageStatus: 'ignored', regressed: false })).toBe(false);
  });

  it('sends triage updates with the fingerprint', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: null });
    await clientErrorsClient.setTriage('a|b|c', 'resolved', 'fixed');
    expect(rpc).toHaveBeenCalledWith('admin_set_client_error_triage', {
      p_fingerprint: 'a|b|c',
      p_status: 'resolved',
      p_note: 'fixed',
    });
  });
});
