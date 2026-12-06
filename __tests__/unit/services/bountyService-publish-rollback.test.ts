/**
 * POS-01 / POS-04: what the composer's bounty wrapper (app/services/bountyService)
 * does when a publish has to be undone, and when the poster is offline.
 *
 *  - The rollback delete passes the bounty's UUID through unchanged (it was
 *    parseInt'ed to NaN, so no rollback ever deleted anything).
 *  - A rollback that did not happen pins the draft to that bounty: posting the
 *    same draft again is refused, even after the 60s replay window, so a retry
 *    can never create a second (possibly funded) bounty.
 *  - A rollback that did happen forgets the replay entry, so a retry posts
 *    afresh instead of "succeeding" with the deleted bounty.
 *  - Offline: an enqueue failure propagates, a queued post says so, and the
 *    draft is cleared only once the queue has actually posted it.
 */

const mockCreate = jest.fn();
const mockDelete = jest.fn();
const mockEnqueue = jest.fn();
const mockGetQueue = jest.fn();
const mockGetQueueByType = jest.fn();
const mockRemoveItem = jest.fn();
const mockFlushQueue = jest.fn();
const mockReadDraft = jest.fn();
const mockClearDraft = jest.fn();
let mockOnline = true;
const queueListeners = new Set<() => void>();

jest.mock('../../../lib/services/bounty-service', () => ({
  bountyService: {
    create: (...a: unknown[]) => mockCreate(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
  assertWorkType: jest.requireActual('../../../lib/services/bounty-service').assertWorkType,
}));

jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: {
    trackEvent: jest.fn().mockResolvedValue(undefined),
    incrementUserProperty: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.mock('../../../lib/services/performance-service', () => ({
  performanceService: { startMeasurement: jest.fn(), endMeasurement: jest.fn().mockResolvedValue(undefined) },
}));

jest.mock('../../../lib/services/role-inference-service', () => ({
  inferRoleFromFirstAction: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../lib/services/offline-queue-service', () => ({
  offlineQueueService: {
    getOnlineStatus: () => mockOnline,
    enqueue: (...a: unknown[]) => mockEnqueue(...a),
    getQueue: () => mockGetQueue(),
    getQueueByType: (...a: unknown[]) => mockGetQueueByType(...a),
    removeItem: (...a: unknown[]) => mockRemoveItem(...a),
    flushQueue: () => mockFlushQueue(),
    addListener: (listener: () => void) => {
      queueListeners.add(listener);
      return () => queueListeners.delete(listener);
    },
  },
}));

jest.mock('../../../lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabaseEnv: { hasUrl: true, hasKey: true, mismatch: false },
}));

jest.mock('../../../lib/utils/data-utils', () => ({
  getCurrentUserId: jest.fn().mockReturnValue('poster-1'),
}));

jest.mock('app/hooks/useBountyDraft', () => ({
  readBountyDraftInProgress: (...a: unknown[]) => mockReadDraft(...a),
  clearBountyDraftForUser: (...a: unknown[]) => mockClearDraft(...a),
}));

import type { BountyDraft } from '../../../app/hooks/useBountyDraft';
import { BountyRollbackFailedError, QueuedBountyPendingError } from '../../../app/services/bountyPublishErrors';
import { __resetIdempotencyCacheForTests, bountyService } from '../../../app/services/bountyService';

const UUID = '3f2a9c1e-7b4d-4e8a-9f10-2c6b5d8e1a47';

const draft = (overrides: Partial<BountyDraft> = {}): BountyDraft =>
  ({
    title: 'Walk my dog twice',
    description: 'Twice round the block, please, in the morning',
    amount: 40,
    isForHonor: false,
    location: '',
    workType: 'online',
    attachments: [],
    ...overrides,
  }) as BountyDraft;

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const emitQueueChange = () => [...queueListeners].forEach((l) => l());

beforeEach(() => {
  jest.clearAllMocks();
  __resetIdempotencyCacheForTests();
  queueListeners.clear();
  mockOnline = true;
  mockGetQueue.mockReturnValue([]);
  mockGetQueueByType.mockReturnValue([]);
  mockCreate.mockResolvedValue({ id: UUID, title: 'Walk my dog twice' });
});

describe('deleteBounty (publish rollback)', () => {
  it('passes the UUID through unchanged', async () => {
    mockDelete.mockResolvedValue(true);
    await expect(bountyService.deleteBounty(UUID)).resolves.toBe(true);
    expect(mockDelete).toHaveBeenCalledWith(UUID);
  });

  it('resolves false, never throws, when the delete fails', async () => {
    mockDelete.mockRejectedValue(new Error('offline'));
    await expect(bountyService.deleteBounty(UUID)).resolves.toBe(false);
  });

  it('after a failed rollback, re-posting the same draft is refused (no second bounty)', async () => {
    await bountyService.createBounty(draft());
    mockDelete.mockResolvedValue(false);
    await bountyService.deleteBounty(UUID);

    const retry = bountyService.createBounty(draft());
    await expect(retry).rejects.toBeInstanceOf(BountyRollbackFailedError);
    await expect(bountyService.createBounty(draft())).rejects.toMatchObject({ bountyId: UUID });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('the refusal outlasts the 60s replay window', async () => {
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValue(1_000_000);
    await bountyService.createBounty(draft());
    mockDelete.mockResolvedValue(false);
    await bountyService.deleteBounty(UUID);

    now.mockReturnValue(1_000_000 + 5 * 60_000);
    await expect(bountyService.createBounty(draft())).rejects.toBeInstanceOf(BountyRollbackFailedError);
    expect(mockCreate).toHaveBeenCalledTimes(1);
    now.mockRestore();
  });

  it('a payment that could not be undone pins the draft the same way', async () => {
    await bountyService.createBounty(draft());
    bountyService.keepUnresolvedBounty(UUID);
    await expect(bountyService.createBounty(draft())).rejects.toBeInstanceOf(BountyRollbackFailedError);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('after a successful rollback a retry posts afresh instead of replaying the deleted bounty', async () => {
    await bountyService.createBounty(draft());
    mockDelete.mockResolvedValue(true);
    await bountyService.deleteBounty(UUID);

    mockCreate.mockResolvedValue({ id: 'second-uuid' });
    const result = await bountyService.createBounty(draft());
    expect(result).toEqual({ bounty: { id: 'second-uuid' }, created: true });
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it('a different draft is not affected by an unresolved one', async () => {
    await bountyService.createBounty(draft());
    mockDelete.mockResolvedValue(false);
    await bountyService.deleteBounty(UUID);

    mockCreate.mockResolvedValue({ id: 'other-uuid' });
    await expect(bountyService.createBounty(draft({ title: 'Mow the front lawn' }))).resolves.toMatchObject({
      created: true,
    });
  });
});

describe('createBounty offline (POS-04)', () => {
  beforeEach(() => {
    mockOnline = false;
  });

  it('an enqueue failure propagates instead of reporting a queued bounty', async () => {
    mockEnqueue.mockRejectedValue(new Error('storage full'));
    await expect(bountyService.createBounty(draft())).rejects.toThrow('storage full');
  });

  it('says the bounty is queued, with a placeholder id', async () => {
    mockEnqueue.mockResolvedValue({ id: 'bounty-q1', status: 'pending' });
    const result = await bountyService.createBounty(draft());
    expect(result.queued).toBe(true);
    expect(String(result.bounty.id)).toMatch(/^temp-/);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('clears the saved draft only once the queue has posted it', async () => {
    mockEnqueue.mockResolvedValue({ id: 'bounty-q1', status: 'pending' });
    mockReadDraft.mockResolvedValue({ title: '  walk my DOG twice ' });
    await bountyService.createBounty(draft());

    mockGetQueue.mockReturnValue([{ id: 'bounty-q1', status: 'pending' }]);
    emitQueueChange();
    mockGetQueue.mockReturnValue([{ id: 'bounty-q1', status: 'processing' }]);
    emitQueueChange();
    await flush();
    expect(mockClearDraft).not.toHaveBeenCalled();

    // Processed successfully: the queue drops the item.
    mockGetQueue.mockReturnValue([]);
    emitQueueChange();
    await flush();
    await flush();
    expect(mockClearDraft).toHaveBeenCalledWith('poster-1');
  });

  it('keeps the draft when the queued item is removed without being posted', async () => {
    mockEnqueue.mockResolvedValue({ id: 'bounty-q1', status: 'pending' });
    mockReadDraft.mockResolvedValue({ title: 'Walk my dog twice' });
    await bountyService.createBounty(draft());

    mockGetQueue.mockReturnValue([{ id: 'bounty-q1', status: 'failed' }]);
    emitQueueChange();
    mockGetQueue.mockReturnValue([]);
    emitQueueChange();
    await flush();
    await flush();
    expect(mockClearDraft).not.toHaveBeenCalled();
  });

  it('keeps a different draft the poster started meanwhile', async () => {
    mockEnqueue.mockResolvedValue({ id: 'bounty-q1', status: 'pending' });
    mockReadDraft.mockResolvedValue({ title: 'Something new' });
    await bountyService.createBounty(draft());

    mockGetQueue.mockReturnValue([{ id: 'bounty-q1', status: 'processing' }]);
    emitQueueChange();
    mockGetQueue.mockReturnValue([]);
    emitQueueChange();
    await flush();
    await flush();
    expect(mockClearDraft).not.toHaveBeenCalled();
  });
});

describe('createBounty online with the same bounty still queued', () => {
  const queued = (status: string) => ({
    id: 'bounty-q1',
    type: 'bounty',
    status,
    data: { bounty: { poster_id: 'poster-1', title: 'Walk My Dog Twice' } },
  });

  it('refuses while the queued copy has not been sent, and nudges the queue', async () => {
    mockGetQueueByType.mockReturnValue([queued('pending')]);
    await expect(bountyService.createBounty(draft())).rejects.toBeInstanceOf(QueuedBountyPendingError);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockFlushQueue).toHaveBeenCalled();
  });

  it('replaces a queued copy that gave up', async () => {
    mockGetQueueByType.mockReturnValue([queued('failed')]);
    await expect(bountyService.createBounty(draft())).resolves.toMatchObject({ created: true });
    expect(mockRemoveItem).toHaveBeenCalledWith('bounty-q1');
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("ignores another poster's or another title's queued bounty", async () => {
    mockGetQueueByType.mockReturnValue([
      { ...queued('pending'), data: { bounty: { poster_id: 'someone-else', title: 'Walk my dog twice' } } },
      { ...queued('pending'), data: { bounty: { poster_id: 'poster-1', title: 'Another job' } } },
    ]);
    await expect(bountyService.createBounty(draft())).resolves.toMatchObject({ created: true });
  });
});
