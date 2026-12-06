// __tests__/lib/services/application-withdrawal.test.ts
//
// Contract for lib/services/application-withdrawal.ts — the shared
// "hunter retracts a pending application" operation used by
// app/tabs/postings-screen.tsx and hooks/useJobManagement.ts (My Jobs).
//
// The one behaviour that matters: `application_withdrawn` fires ONLY after the
// delete is confirmed — never on a lookup miss, a failed delete, or a thrown
// error.

jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));

jest.mock('../../../lib/utils/hunter-hidden-bounties', () => ({
  hideBountyForHunter: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../lib/services/bounty-request-service', () => ({
  bountyRequestService: {
    getAll: jest.fn(),
    delete: jest.fn(),
  },
}));

import { withdrawApplication, discardApplication } from '../../../lib/services/application-withdrawal';
import { analyticsService } from '../../../lib/services/analytics-service';
import { bountyRequestService } from '../../../lib/services/bounty-request-service';
import { hideBountyForHunter } from '../../../lib/utils/hunter-hidden-bounties';
import { COPY } from '../../../lib/utils/app-error';

const mockGetAll = bountyRequestService.getAll as jest.Mock;
const mockDelete = bountyRequestService.delete as jest.Mock;
const mockTrack = analyticsService.trackEvent as jest.Mock;
const mockHide = hideBountyForHunter as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
});

describe('withdrawApplication', () => {
  it('deletes the pending request and emits application_withdrawn on success', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-42' }]);
    mockDelete.mockResolvedValue(true);

    const result = await withdrawApplication({
      bountyId: 7,
      currentUserId: 'hunter-1',
      surface: 'my_postings',
    });

    expect(mockGetAll).toHaveBeenCalledWith({
      bountyId: '7',
      userId: 'hunter-1',
      status: 'pending',
      throwOnError: true,
    });
    expect(mockDelete).toHaveBeenCalledWith('req-42');
    expect(result).toEqual({ applicationId: 'req-42' });
    expect(mockTrack).toHaveBeenCalledWith('application_withdrawn', {
      role: 'hunter',
      bounty_id: '7',
      application_id: 'req-42',
      surface: 'my_postings',
    });
  });

  it('passes the caller surface through to the event', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-1' }]);
    mockDelete.mockResolvedValue(true);

    await withdrawApplication({
      bountyId: 'b-1',
      currentUserId: 'hunter-1',
      surface: 'inbox',
    });

    expect(mockTrack).toHaveBeenCalledWith(
      'application_withdrawn',
      expect.objectContaining({ surface: 'inbox' })
    );
  });

  it('fails fast when the current user session is unresolved', async () => {
    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: undefined, surface: 'inbox' })
    ).rejects.toThrow('signed in');

    expect(mockGetAll).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws and does NOT emit when no application exists', async () => {
    mockGetAll.mockResolvedValue([]);

    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('No application found for this bounty');

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws a clear error and does NOT delete when the application is already accepted', async () => {
    // No pending row, but an accepted one exists for the same bounty.
    mockGetAll
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'req-3', status: 'accepted' }]);

    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('already been accepted');

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws a clear error and does NOT delete when the application was rejected', async () => {
    mockGetAll
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'req-4', status: 'rejected' }]);

    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('already been rejected');

    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws and does NOT emit when the delete reports failure', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-9' }]);
    mockDelete.mockResolvedValue(false);

    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('Failed to withdraw application');

    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('propagates a thrown delete error without emitting', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-9' }]);
    mockDelete.mockRejectedValue(new Error('network down'));

    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('network down');

    expect(mockTrack).not.toHaveBeenCalled();
  });

  // HUN-13: offline used to read as "No application found" while the offer
  // was still live.
  it('a failed lookup is a connection error, never "No application found"', async () => {
    mockGetAll.mockRejectedValue({
      message: 'TypeError: Network request failed',
      details: 'TypeError: Network request failed',
      hint: '',
      code: '',
    });

    const err = await withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' }).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(COPY.network);
    expect((err as Error).message).not.toMatch(/No application found/);
    expect(err).toMatchObject({ name: 'AppError', category: 'network', retryable: true });
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('a failed second lookup is a connection error too', async () => {
    mockGetAll.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('Network request timed out after 15000ms'));

    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow(COPY.timeout);
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('does not reject the caller if the analytics emit rejects', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-9' }]);
    mockDelete.mockResolvedValue(true);
    mockTrack.mockRejectedValueOnce(new Error('posthog down'));

    await expect(
      withdrawApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).resolves.toEqual({ applicationId: 'req-9' });
  });
});

describe('discardApplication', () => {
  it('hides the rejected application (never deletes it) and emits application_discarded', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-4', status: 'rejected' }]);

    const result = await discardApplication({
      bountyId: 7,
      currentUserId: 'hunter-1',
      surface: 'my_postings',
    });

    expect(mockGetAll).toHaveBeenCalledWith({
      bountyId: '7',
      userId: 'hunter-1',
      throwOnError: true,
    });
    // Rejected rows feed the request-outcome metrics, so they must survive.
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockHide).toHaveBeenCalledWith('hunter-1', 7);
    expect(result).toEqual({ applicationId: 'req-4' });
    expect(mockTrack).toHaveBeenCalledWith('application_discarded', {
      role: 'hunter',
      bounty_id: '7',
      application_id: 'req-4',
      surface: 'my_postings',
    });
  });

  it('fails fast when the current user session is unresolved', async () => {
    await expect(
      discardApplication({ bountyId: 7, currentUserId: undefined, surface: 'inbox' })
    ).rejects.toThrow('signed in');

    expect(mockGetAll).not.toHaveBeenCalled();
    expect(mockHide).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('a failed lookup is a connection error, never "No rejected application found"', async () => {
    mockGetAll.mockRejectedValue(new Error('Network request failed'));

    await expect(
      discardApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow(COPY.network);
    expect(mockHide).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws and does NOT hide when no application exists at all', async () => {
    mockGetAll.mockResolvedValue([]);

    await expect(
      discardApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('No rejected application found');

    expect(mockHide).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws a clear error and does NOT hide when the application is still pending', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-5', status: 'pending' }]);

    await expect(
      discardApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('still pending');

    expect(mockHide).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws a clear error and does NOT hide when the application was accepted', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-6', status: 'accepted' }]);

    await expect(
      discardApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('already been accepted');

    expect(mockHide).not.toHaveBeenCalled();
    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('throws and does NOT emit when the hide cannot be recorded', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-7', status: 'rejected' }]);
    mockHide.mockRejectedValueOnce(new Error('storage unavailable'));

    await expect(
      discardApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).rejects.toThrow('Failed to discard application');

    expect(mockTrack).not.toHaveBeenCalled();
  });

  it('does not reject the caller if the analytics emit rejects', async () => {
    mockGetAll.mockResolvedValue([{ id: 'req-8', status: 'rejected' }]);
    mockTrack.mockRejectedValueOnce(new Error('posthog down'));

    await expect(
      discardApplication({ bountyId: 7, currentUserId: 'hunter-1', surface: 'inbox' })
    ).resolves.toEqual({ applicationId: 'req-8' });
  });
});
