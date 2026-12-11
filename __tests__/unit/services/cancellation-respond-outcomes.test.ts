/**
 * Accept / reject a hunter's cancellation request: what the service reports
 * when only part of it happened (error-handling audit 2026-12-04).
 *
 *  - POS-12: only a pending request is answered, and the write is
 *    conditional on it still being pending, so a second answer can't refund
 *    again or overwrite the first.
 *  - PAY-09: "the bounty has been cancelled" only when it was; a refund that
 *    ran before a failed write is reported as issued.
 *  - POS-11: a failed read can be told apart from "no request".
 *  - #1112: reopening for other hunters reports why the server refused.
 */
jest.mock('../../../lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: { from: jest.fn(), rpc: jest.fn() },
}));
jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { error: jest.fn(), warn: jest.fn(), warning: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../../lib/services/bounty-service', () => ({
  bountyService: { getById: jest.fn(), update: jest.fn() },
}));

import { cancellationService } from '../../../lib/services/cancellation-service';
import { bountyService } from '../../../lib/services/bounty-service';
import { analyticsService } from '../../../lib/services/analytics-service';
import { supabase } from '../../../lib/supabase';

const pending = { id: 'c1', bountyId: 'b1', requesterId: 'h1', requesterType: 'hunter' as const, status: 'pending' as const };

/** update(patch).eq(...).eq(...).select('id') resolving to `result`; records the filters. */
function updateChain(result: { data: unknown; error: unknown }) {
  const filters: [string, unknown][] = [];
  const patches: unknown[] = [];
  const chain: any = {
    update: jest.fn((patch: unknown) => {
      patches.push(patch);
      return chain;
    }),
    eq: jest.fn((col: string, val: unknown) => {
      filters.push([col, val]);
      return chain;
    }),
    select: jest.fn(async () => result),
  };
  (supabase.from as jest.Mock).mockReturnValue(chain);
  return { chain, filters, patches };
}

let getById: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  getById = jest.spyOn(cancellationService, 'getCancellationById').mockResolvedValue(pending as any);
  jest.spyOn(cancellationService, 'updateUserStats').mockResolvedValue(undefined as any);
  (bountyService.getById as jest.Mock).mockResolvedValue({ id: 'b1', amount: 40, title: 'Paint', accepted_by: 'h1' });
  (bountyService.update as jest.Mock).mockResolvedValue({});
});

describe('acceptCancellationWithOutcome', () => {
  it('POS-12: a request that is no longer pending is not refunded again', async () => {
    getById.mockResolvedValue({ ...pending, status: 'accepted' });
    const refund = jest.fn().mockResolvedValue(true);

    const outcome = await cancellationService.acceptCancellationWithOutcome('c1', 'p1', undefined, refund);

    expect(outcome).toEqual({ accepted: false, refund: 'not_attempted', bountyCancelled: false, notPending: true });
    expect(refund).not.toHaveBeenCalled();
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('POS-12: records the answer only while the request is still pending', async () => {
    const { filters, patches } = updateChain({ data: [{ id: 'c1' }], error: null });

    const outcome = await cancellationService.acceptCancellationWithOutcome('c1', 'p1', 'ok', jest.fn().mockResolvedValue(true));

    expect(filters).toEqual([['id', 'c1'], ['status', 'pending']]);
    expect(patches[0]).toEqual(expect.objectContaining({ status: 'accepted', responder_id: 'p1', refund_amount: 40 }));
    expect(outcome).toEqual({ accepted: true, refund: 'issued', bountyCancelled: true, error: undefined });
  });

  it('PAY-09: a refund followed by a write that matched nothing is reported as issued, not failed', async () => {
    updateChain({ data: [], error: null });

    const outcome = await cancellationService.acceptCancellationWithOutcome('c1', 'p1', undefined, jest.fn().mockResolvedValue(true));

    expect(outcome.accepted).toBe(false);
    expect(outcome.refund).toBe('issued');
    expect(bountyService.update).not.toHaveBeenCalled();
  });

  it('PAY-09: a refund followed by a failed write is reported as issued', async () => {
    updateChain({ data: null, error: { code: '42501', message: 'permission denied' } });

    const outcome = await cancellationService.acceptCancellationWithOutcome('c1', 'p1', undefined, jest.fn().mockResolvedValue(true));

    expect(outcome).toEqual(
      expect.objectContaining({ accepted: false, refund: 'issued', error: expect.objectContaining({ code: '42501' }) })
    );
  });

  it('PAY-09: accepted, but the bounty status write failed: not "cancelled"', async () => {
    updateChain({ data: [{ id: 'c1' }], error: null });
    const refused = new Error('bounty_status_transition_not_allowed');
    (bountyService.update as jest.Mock).mockRejectedValue(refused);

    const outcome = await cancellationService.acceptCancellationWithOutcome('c1', 'p1', undefined, jest.fn().mockResolvedValue(true));

    expect(outcome).toEqual({ accepted: true, refund: 'issued', bountyCancelled: false, error: refused });
    // The boolean form keeps its meaning: the request is accepted.
    updateChain({ data: [{ id: 'c1' }], error: null });
    expect(await cancellationService.acceptCancellation('c1', 'p1', undefined, jest.fn().mockResolvedValue(true))).toBe(true);
  });

  it('a refund call that lost its connection is unknown, not failed', async () => {
    const dropped = Object.assign(new Error('Network error. Please check your connection and try again.'), {
      code: 'network_error',
      httpStatus: 0,
    });

    const outcome = await cancellationService.acceptCancellationWithOutcome('c1', 'p1', undefined, jest.fn().mockRejectedValue(dropped));

    expect(outcome).toEqual({ accepted: false, refund: 'unknown', bountyCancelled: false, error: dropped });
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('a refund the server refused is failed, and nothing is recorded', async () => {
    const refused = Object.assign(new Error('Refund could not be processed.'), { code: 'refund_failed', httpStatus: 502 });

    const outcome = await cancellationService.acceptCancellationWithOutcome('c1', 'p1', undefined, jest.fn().mockRejectedValue(refused));

    expect(outcome.refund).toBe('failed');
    expect(outcome.accepted).toBe(false);
    expect(supabase.from).not.toHaveBeenCalled();
  });
});

describe('rejectCancellationWithOutcome', () => {
  it('POS-12: a request that is no longer pending is left alone', async () => {
    getById.mockResolvedValue({ ...pending, status: 'accepted' });

    const outcome = await cancellationService.rejectCancellationWithOutcome('c1', 'p1', 'no');

    expect(outcome).toEqual({ rejected: false, bountyReverted: false, notPending: true });
    expect(supabase.from).not.toHaveBeenCalled();
  });

  it('POS-12: answered elsewhere between the read and the write', async () => {
    const { filters } = updateChain({ data: [], error: null });
    getById.mockResolvedValueOnce(pending as any).mockResolvedValueOnce({ ...pending, status: 'accepted' } as any);

    const outcome = await cancellationService.rejectCancellationWithOutcome('c1', 'p1', 'no');

    expect(filters).toEqual([['id', 'c1'], ['status', 'pending']]);
    expect(outcome).toEqual({ rejected: false, bountyReverted: false, notPending: true });
    expect(bountyService.update).not.toHaveBeenCalled();
  });

  it('a dropped connection is unknown', async () => {
    updateChain({ data: null, error: { code: '', message: 'TypeError: Network request failed' } });

    const outcome = await cancellationService.rejectCancellationWithOutcome('c1', 'p1', 'no');

    expect(outcome.rejected).toBe(false);
    expect(outcome.unknown).toBe(true);
  });

  it('rejected, but the bounty did not go back to in progress', async () => {
    updateChain({ data: [{ id: 'c1' }], error: null });
    (bountyService.update as jest.Mock).mockRejectedValue(new Error('refused'));

    const outcome = await cancellationService.rejectCancellationWithOutcome('c1', 'p1', 'no');

    expect(bountyService.update).toHaveBeenCalledWith('b1', { status: 'in_progress' });
    expect(outcome).toEqual(expect.objectContaining({ rejected: true, bountyReverted: false }));
  });
});

describe('getCancellationByBountyId', () => {
  function readChain(result: { data: unknown; error: unknown }) {
    const chain: any = {};
    for (const op of ['select', 'eq', 'order', 'limit']) chain[op] = () => chain;
    chain.maybeSingle = async () => result;
    (supabase.from as jest.Mock).mockReturnValue(chain);
  }

  it('POS-11: a failed read throws when asked to, instead of looking like "no request"', async () => {
    readChain({ data: null, error: { code: '', message: 'TypeError: Network request failed' } });
    await expect(cancellationService.getCancellationByBountyId('b1', { throwOnError: true })).rejects.toMatchObject({
      message: 'TypeError: Network request failed',
    });
    // Other callers keep the old contract.
    readChain({ data: null, error: { code: '', message: 'TypeError: Network request failed' } });
    expect(await cancellationService.getCancellationByBountyId('b1')).toBeNull();
  });

  it('no request is still null with throwOnError', async () => {
    readChain({ data: null, error: null });
    expect(await cancellationService.getCancellationByBountyId('b1', { throwOnError: true })).toBeNull();
  });
});

describe('reopenAfterHunterCancellation (#1112)', () => {
  function rpcResult(result: { data: unknown; error: unknown }) {
    const single = jest.fn(async () => result);
    (supabase.rpc as jest.Mock).mockReturnValue({ single });
  }

  it('calls the server once and counts the hunter\'s withdrawal', async () => {
    rpcResult({ data: { id: 'c1', bounty_id: 'b1', requester_id: 'h1', status: 'accepted' }, error: null });

    const outcome = await cancellationService.reopenAfterHunterCancellation('c1', 'Thanks anyway');

    expect(outcome).toEqual({ reopened: true });
    expect(supabase.rpc).toHaveBeenCalledWith('reopen_bounty_after_hunter_cancellation', {
      p_cancellation_id: 'c1',
      p_response_message: 'Thanks anyway',
    });
    // Nothing is written from the client: the RPC does the whole change.
    expect(supabase.from).not.toHaveBeenCalled();
    expect(cancellationService.updateUserStats).toHaveBeenCalledWith('h1', 'withdrawal');
    expect(analyticsService.trackEvent).toHaveBeenCalledWith('cancellation_request_answered', {
      bounty_id: 'b1',
      cancellation_id: 'c1',
      answer: 'reopen',
    });
  });

  it.each([
    ['reopen_not_supported_for_card_payment', 'card_payment'],
    ['reopen_blocked_by_open_dispute', 'dispute_open'],
    ['reopen_blocked_refund_in_progress', 'refund_in_progress'],
    ['reopen_blocked_work_submitted', 'work_submitted'],
    ['reopen_requires_held_escrow', 'no_escrow'],
  ])('%s is reported as refusal %s', async (message, refusal) => {
    rpcResult({ data: null, error: { code: 'P0001', message } });

    const outcome = await cancellationService.reopenAfterHunterCancellation('c1');

    expect(outcome).toEqual(expect.objectContaining({ reopened: false, refusal }));
    expect(cancellationService.updateUserStats).not.toHaveBeenCalled();
  });

  it('an already answered request is notPending', async () => {
    rpcResult({ data: null, error: { code: 'P0001', message: 'cancellation_not_pending' } });
    expect(await cancellationService.reopenAfterHunterCancellation('c1')).toEqual({ reopened: false, notPending: true });
  });

  it('a server without the function says reopening is unavailable', async () => {
    rpcResult({ data: null, error: { code: 'PGRST202', message: 'Could not find the function' } });
    expect(await cancellationService.reopenAfterHunterCancellation('c1')).toEqual(
      expect.objectContaining({ reopened: false, refusal: 'unavailable' })
    );
  });

  it('any other failure passes its error on for the screen to classify', async () => {
    const dropped = { code: '', message: 'TypeError: Network request failed' };
    rpcResult({ data: null, error: dropped });
    expect(await cancellationService.reopenAfterHunterCancellation('c1')).toEqual({ reopened: false, error: dropped });
  });
});
