const mockRpc = jest.fn();
const mockTrack = jest.fn();
const mockWarn = jest.fn();
jest.mock('../../lib/supabase', () => ({ supabase: { rpc: (...a: unknown[]) => mockRpc(...a) } }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: (...a: unknown[]) => mockTrack(...a) },
}));
jest.mock('../../lib/utils/error-logger', () => ({ logger: { warning: (...a: unknown[]) => mockWarn(...a) } }));

import { invitePastHelper } from '../../lib/services/rehire-invite-service';

describe('invitePastHelper (#1317)', () => {
  beforeEach(() => jest.clearAllMocks());

  it('asks the server to tell this helper about this job', async () => {
    mockRpc.mockResolvedValue({ data: 'sent', error: null });
    await expect(invitePastHelper('job-1', 'helper-1')).resolves.toBe('sent');
    expect(mockRpc).toHaveBeenCalledWith('invite_past_helper', { p_bounty_id: 'job-1', p_helper_id: 'helper-1' });
    expect(mockTrack).toHaveBeenCalledWith('rehire_invite_sent', { bounty_id: 'job-1', already_sent: false });
  });

  it('counts an earlier notice for the same job as told', async () => {
    mockRpc.mockResolvedValue({ data: 'already_sent', error: null });
    await expect(invitePastHelper('job-1', 'helper-1')).resolves.toBe('sent');
    expect(mockTrack).toHaveBeenCalledWith('rehire_invite_sent', { bounty_id: 'job-1', already_sent: true });
  });

  it('records the reason for a refusal without logging it as a fault', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { message: 'helper_unavailable', code: '42501' } });
    await expect(invitePastHelper('job-1', 'helper-1')).resolves.toBe('not_sent');
    expect(mockTrack).toHaveBeenCalledWith('rehire_invite_skipped', { bounty_id: 'job-1', reason: 'helper_unavailable' });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it('records a job held for review as its own reason (20261229120000)', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { message: 'job_held_for_review', code: '22023' } });
    await expect(invitePastHelper('job-1', 'helper-1')).resolves.toBe('not_sent');
    expect(mockTrack).toHaveBeenCalledWith('rehire_invite_skipped', { bounty_id: 'job-1', reason: 'job_held_for_review' });
    expect(mockWarn).not.toHaveBeenCalled();
  });

  it.each([
    ['a rejected call', () => mockRpc.mockRejectedValue(new Error('Network request failed'))],
    ['an unknown database error', () => mockRpc.mockResolvedValue({ data: null, error: { message: 'boom' } })],
    ['an answer it does not know', () => mockRpc.mockResolvedValue({ data: null, error: null })],
  ])('never throws and never claims the helper was told: %s', async (_name, arrange) => {
    arrange();
    await expect(invitePastHelper('job-1', 'helper-1')).resolves.toBe('not_sent');
    expect(mockTrack).toHaveBeenCalledWith('rehire_invite_skipped', { bounty_id: 'job-1', reason: 'error' });
    expect(mockWarn).toHaveBeenCalledTimes(1);
  });
});
