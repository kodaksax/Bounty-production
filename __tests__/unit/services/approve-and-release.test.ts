// jest.mock is hoisted above these imports by ts-jest's built-in jest-hoist
// transformer (the same mechanism babel-plugin-jest-hoist provides for
// babel-jest), so the mock factory runs before completion-approval.ts's own
// `require('./analytics-service')` resolves. It is written above the imports
// anyway so the ordering doesn't rely on that hoisting to read correctly.
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn(() => Promise.resolve()) },
}));

import { ApprovalNotRecordedError, approveAndRelease } from '../../../lib/services/completion-approval';
import { analyticsService } from '../../../lib/services/analytics-service';

const trackEvent = analyticsService.trackEvent as jest.Mock;

beforeEach(() => {
  trackEvent.mockClear();
});

describe('approveAndRelease', () => {
  test('calls release before approval and notifies hunter', async () => {
    const calls: string[] = [];

    const releaseFn = jest.fn(async () => {
      calls.push('release');
      return true;
    });
    const approveFn = jest.fn(async () => {
      calls.push('approve');
      return true;
    });
    const notifyFn = jest.fn(async () => {
      calls.push('notify');
    });

    const ok = await approveAndRelease({
      bountyId: 'b1',
      hunterId: 'h1',
      title: 't1',
      isForHonor: false,
      releaseFn,
      approveFn,
      notifyFn,
    });

    expect(ok).toBe(true);
    expect(releaseFn).toHaveBeenCalled();
    expect(approveFn).toHaveBeenCalled();
    expect(notifyFn).toHaveBeenCalled();
    // Ensure order
    expect(calls).toEqual(['release', 'approve', 'notify']);
  });

  test('does not approve when release fails', async () => {
    const calls: string[] = [];

    const releaseFn = jest.fn(async () => {
      calls.push('release');
      return false;
    });
    const approveFn = jest.fn(async () => {
      calls.push('approve');
      return true;
    });
    const notifyFn = jest.fn(async () => {
      calls.push('notify');
    });

    const ok = await approveAndRelease({
      bountyId: 'b2',
      hunterId: 'h2',
      title: 't2',
      isForHonor: false,
      releaseFn,
      approveFn,
      notifyFn,
    });

    expect(ok).toBe(false);
    expect(approveFn).not.toHaveBeenCalled();
    expect(releaseFn).toHaveBeenCalled();
    expect(notifyFn).not.toHaveBeenCalled();
    expect(calls).toEqual(['release']);
  });

  test('does not approve when release throws', async () => {
    const approveFn = jest.fn(async () => true);
    const releaseFn = jest.fn(async () => {
      throw new Error('release transport timeout');
    });

    await expect(
      approveAndRelease({
        bountyId: 'b3',
        hunterId: 'h3',
        title: 't3',
        isForHonor: false,
        releaseFn,
        approveFn,
      })
    ).rejects.toThrow('release transport timeout');

    expect(approveFn).not.toHaveBeenCalled();
    expect(releaseFn).toHaveBeenCalled();
  });

  test('emits escrow_released with bounty, amount and both person ids once release settles', async () => {
    const ok = await approveAndRelease({
      bountyId: 'b4',
      hunterId: 'h4',
      title: 't4',
      isForHonor: false,
      amount: 25,
      posterId: 'p4',
      releaseFn: jest.fn(async () => true),
      approveFn: jest.fn(async () => true),
    });

    expect(ok).toBe(true);
    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(trackEvent).toHaveBeenCalledWith('escrow_released', {
      bounty_id: 'b4',
      bountyId: 'b4',
      amount: 25,
      hunter_person_id: 'h4',
      poster_person_id: 'p4',
      via: 'approve_submission',
    });
  });

  test('emits payment_failed at the release stage, never escrow_released, when release is not confirmed', async () => {
    await approveAndRelease({
      bountyId: 'b5',
      hunterId: 'h5',
      title: 't5',
      isForHonor: false,
      releaseFn: jest.fn(async () => false),
      approveFn: jest.fn(async () => true),
    });

    expect(trackEvent).toHaveBeenCalledTimes(1);
    expect(trackEvent).toHaveBeenCalledWith(
      'payment_failed',
      expect.objectContaining({
        bounty_id: 'b5',
        stage: 'release',
        error_code: 'release_not_confirmed',
      })
    );
  });

  test('emits payment_failed with the shared failure props when release throws', async () => {
    await expect(
      approveAndRelease({
        bountyId: 'b6',
        hunterId: 'h6',
        title: 't6',
        isForHonor: false,
        releaseFn: jest.fn(async () => {
          throw new Error('boom');
        }),
        approveFn: jest.fn(async () => true),
      })
    ).rejects.toThrow('boom');

    expect(trackEvent).toHaveBeenCalledWith(
      'payment_failed',
      expect.objectContaining({ bounty_id: 'b6', stage: 'release', error_code: 'unknown', error_message: 'boom' })
    );
    expect(trackEvent).not.toHaveBeenCalledWith('escrow_released', expect.anything());
  });

  test('includes architecture on escrow_released when the caller supplies it', async () => {
    await approveAndRelease({
      bountyId: 'b8',
      hunterId: 'h8',
      title: 't8',
      isForHonor: false,
      architecture: 'v2',
      releaseFn: jest.fn(async () => true),
      approveFn: jest.fn(async () => true),
    });

    expect(trackEvent).toHaveBeenCalledWith(
      'escrow_released',
      expect.objectContaining({ bounty_id: 'b8', architecture: 'v2' })
    );
  });

  test('emits escrow_release_pending instead of escrow_released for v3, since releaseFn returning true only means the transfer was accepted, not settled', async () => {
    await approveAndRelease({
      bountyId: 'b9',
      hunterId: 'h9',
      title: 't9',
      isForHonor: false,
      architecture: 'v3',
      releaseFn: jest.fn(async () => true),
      approveFn: jest.fn(async () => true),
    });

    expect(trackEvent).toHaveBeenCalledWith(
      'escrow_release_pending',
      expect.objectContaining({ bounty_id: 'b9', architecture: 'v3' })
    );
    expect(trackEvent).not.toHaveBeenCalledWith('escrow_released', expect.anything());
  });

  test('emits nothing for honor bounties, which have no release', async () => {
    const ok = await approveAndRelease({
      bountyId: 'b7',
      hunterId: 'h7',
      title: 't7',
      isForHonor: true,
      releaseFn: jest.fn(async () => true),
      approveFn: jest.fn(async () => true),
    });

    expect(ok).toBe(true);
    expect(trackEvent).not.toHaveBeenCalled();
  });
});

describe('approveAndRelease duplicate protection', () => {
  function gate() {
    let open!: () => void;
    const promise = new Promise<boolean>((res) => {
      open = () => res(true);
    });
    return { promise, open };
  }

  test('a double-tapped approve releases once; both callers get the result', async () => {
    const release = gate();
    const releaseFn = jest.fn(() => release.promise);
    const approveFn = jest.fn(async () => true);
    const opts = { bountyId: 'dup-1', hunterId: 'h1', title: 't', isForHonor: false, releaseFn, approveFn };

    const first = approveAndRelease(opts);
    const second = approveAndRelease(opts);
    release.open();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(releaseFn).toHaveBeenCalledTimes(1);
    expect(approveFn).toHaveBeenCalledTimes(1);
  });

  test('two different bounties release independently', async () => {
    const releaseFn = jest.fn(async () => true);
    const approveFn = jest.fn(async () => true);
    await Promise.all([
      approveAndRelease({ bountyId: 'dup-2', hunterId: 'h', title: 't', isForHonor: false, releaseFn, approveFn }),
      approveAndRelease({ bountyId: 'dup-3', hunterId: 'h', title: 't', isForHonor: false, releaseFn, approveFn }),
    ]);
    expect(releaseFn).toHaveBeenCalledTimes(2);
  });

  test('after a failed release the poster can retry', async () => {
    const releaseFn = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const approveFn = jest.fn(async () => true);
    const opts = { bountyId: 'dup-4', hunterId: 'h', title: 't', isForHonor: false, releaseFn, approveFn };

    await expect(approveAndRelease(opts)).resolves.toBe(false);
    await expect(approveAndRelease(opts)).resolves.toBe(true);
    expect(releaseFn).toHaveBeenCalledTimes(2);
  });
});

describe('approveAndRelease after the money moved (POS-15)', () => {
  test('an approval error after a release says the payment was released, without the raw error', async () => {
    const pgError = Object.assign(new Error('new row violates row-level security policy for table "completion_submissions"'), {
      code: '42501',
    });
    const outcome = approveAndRelease({
      bountyId: 'nr-1',
      hunterId: 'h',
      title: 't',
      isForHonor: false,
      releaseFn: jest.fn(async () => true),
      approveFn: jest.fn(async () => {
        throw pgError;
      }),
    });
    await expect(outcome).rejects.toBeInstanceOf(ApprovalNotRecordedError);
    await expect(outcome).rejects.toMatchObject({ name: 'ApprovalNotRecordedError', released: true });
    await expect(outcome).rejects.not.toThrow(/row-level security/);
  });

  test('a non-Error approval failure after a release is not reported as "not confirmed"', async () => {
    await expect(
      approveAndRelease({
        bountyId: 'nr-2',
        hunterId: 'h',
        title: 't',
        isForHonor: false,
        releaseFn: jest.fn(async () => true),
        approveFn: jest.fn(async () => {
          throw { code: '42501', message: 'permission denied' };
        }),
      })
    ).rejects.toBeInstanceOf(ApprovalNotRecordedError);
  });

  test('a release error is still passed on unchanged (nothing moved)', async () => {
    await expect(
      approveAndRelease({
        bountyId: 'nr-3',
        hunterId: 'h',
        title: 't',
        isForHonor: false,
        releaseFn: jest.fn(async () => {
          throw new Error('The hunter has not set up their payout account.');
        }),
        approveFn: jest.fn(async () => true),
      })
    ).rejects.toThrow('The hunter has not set up their payout account.');
  });
});
