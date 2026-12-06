/**
 * Senior-first poster audit (2026-11-14), fix 3: review-and-verify's
 * "Approve and continue to payment" released the money on one tap. The job
 * page no longer links here (it opens PosterReviewModal), but the screen is
 * still reachable from lib/navigation/manage-route.ts, so it now asks first
 * in the same words as PosterReviewModal. approveAndRelease is untouched and
 * runs only after that confirmation.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockApproveAndRelease = jest.fn();

jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ releaseFunds: jest.fn() }) }));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'poster-1' }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: {
    getById: jest.fn().mockResolvedValue({
      id: 'b1',
      title: 'Clear the garage',
      amount: 60,
      is_for_honor: false,
      status: 'in_progress',
      poster_id: 'poster-1',
      accepted_by: 'hunter-1',
    }),
  },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn().mockResolvedValue([]) },
}));
// The hunter's card reads public_profiles (POS-03: the legacy profileService
// REST route doesn't exist, so approval used to be blocked forever).
const mockGetProfileById = jest.fn();
jest.mock('../../lib/services/auth-profile-service', () => ({
  authProfileService: { getProfileById: (...a: unknown[]) => mockGetProfileById(...a) },
}));
jest.mock('../../lib/services/ratings', () => ({
  ratingsService: { getAggregatedStats: jest.fn().mockResolvedValue({ averageRating: 0, ratingCount: 0 }) },
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: {
    getSubmissionForReview: jest.fn().mockResolvedValue({
      id: 's1',
      bounty_id: 'b1',
      hunter_id: 'hunter-1',
      status: 'pending',
      proof_items: [],
    }),
    approveSubmission: jest.fn(),
    submitRating: jest.fn(),
    requestRevision: jest.fn(),
  },
}));
jest.mock('../../lib/services/completion-approval', () => ({
  approveAndRelease: (...a: unknown[]) => mockApproveAndRelease(...a),
}));

import ReviewAndVerifyScreen from '../../app/postings/[bountyId]/review-and-verify';

function lastAlert() {
  const calls = (Alert.alert as jest.Mock).mock.calls;
  const [title, message, buttons] = calls[calls.length - 1];
  return { title, message, buttons: buttons ?? [] };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockApproveAndRelease.mockResolvedValue(true);
  mockGetProfileById.mockResolvedValue({ id: 'hunter-1', username: 'ana_hunts', avatar: undefined });
});

describe('review-and-verify approval', () => {
  async function tapApprove() {
    render(<ReviewAndVerifyScreen />);
    const button = await screen.findByText('Approve and continue to payment');
    // Wait until the hunter's pending submission has loaded and enabled it.
    await waitFor(() => expect(screen.getByText('ana_hunts')).toBeTruthy());
    await act(async () => {
      fireEvent.press(button);
    });
  }

  it('asks before releasing, and one tap releases nothing', async () => {
    await tapApprove();
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
    const confirm = lastAlert();
    expect(confirm.title).toBe('Complete and release payment?');
    expect(confirm.message).toContain('release $60.00 to ana_hunts');
    expect(confirm.message).toContain('cannot be undone');
  });

  it('"Back to review" releases nothing', async () => {
    await tapApprove();
    const back = lastAlert().buttons.find((b: any) => b.style === 'cancel');
    expect(back.text).toBe('Back to review');
    expect(back.onPress).toEqual(expect.any(Function));
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });

  it('confirming runs the existing approveAndRelease once', async () => {
    await tapApprove();
    const go = lastAlert().buttons.find((b: any) => b.text === 'Release payment');
    await act(async () => {
      go.onPress();
    });
    await waitFor(() => expect(mockApproveAndRelease).toHaveBeenCalledTimes(1));
    expect(mockApproveAndRelease.mock.calls[0][0]).toEqual(
      expect.objectContaining({ bountyId: 'b1', hunterId: 'hunter-1', amount: 60 })
    );
  });

  it('blocks another dialog and ignores a stale confirmation after approval settles', async () => {
    let finish: (v: boolean) => void = () => {};
    mockApproveAndRelease.mockImplementation(() => new Promise(r => (finish = r)));
    render(<ReviewAndVerifyScreen />);
    const button = await screen.findByText('Approve and continue to payment');
    await waitFor(() => expect(screen.getByText('ana_hunts')).toBeTruthy());
    await act(async () => {
      fireEvent.press(button);
      fireEvent.press(button);
    });
    expect(Alert.alert).toHaveBeenCalledTimes(1);

    const staleConfirmation = lastAlert().buttons.find((b: any) => b.text === 'Release payment');
    await act(async () => {
      staleConfirmation.onPress();
    });
    expect(mockApproveAndRelease).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish(true);
    });
    await waitFor(() => expect(Alert.alert).toHaveBeenCalledTimes(2));
    await act(async () => {
      // A confirmation callback already queued by the native dialog must
      // remain consumed after the first approval has settled.
      staleConfirmation.onPress();
    });
    expect(mockApproveAndRelease).toHaveBeenCalledTimes(1);
  });

  it('allows another confirmation after cancellation or a retryable failure', async () => {
    await tapApprove();
    const cancel = lastAlert().buttons.find((b: any) => b.style === 'cancel');
    await act(async () => {
      cancel.onPress();
    });
    fireEvent.press(screen.getByText('Approve and continue to payment'));
    expect(Alert.alert).toHaveBeenCalledTimes(2);

    mockApproveAndRelease.mockResolvedValue(false);
    const retry = lastAlert().buttons.find((b: any) => b.text === 'Release payment');
    await act(async () => {
      retry.onPress();
    });
    await waitFor(() => expect(mockApproveAndRelease).toHaveBeenCalledTimes(1));
    fireEvent.press(screen.getByText('Approve and continue to payment'));
    expect(Alert.alert).toHaveBeenCalledTimes(4);
  });
});

describe('review-and-verify approval errors', () => {
  async function confirmRelease(waitForName = true) {
    render(<ReviewAndVerifyScreen />);
    const button = await screen.findByText('Approve and continue to payment');
    if (waitForName) await waitFor(() => expect(screen.getByText('ana_hunts')).toBeTruthy());
    await waitFor(() => expect(button.parent?.parent?.props.disabled ?? false).toBe(false));
    await act(async () => {
      fireEvent.press(button);
    });
    const go = lastAlert().buttons.find((b: any) => b.text === 'Release payment');
    await act(async () => {
      go.onPress();
    });
  }

  it('approves with the accepted hunter id even when the profile lookup fails (POS-03)', async () => {
    mockGetProfileById.mockResolvedValue(null);
    await confirmRelease(false);
    await waitFor(() => expect(mockApproveAndRelease).toHaveBeenCalledTimes(1));
    expect(mockApproveAndRelease.mock.calls[0][0]).toEqual(expect.objectContaining({ hunterId: 'hunter-1' }));
    expect((Alert.alert as jest.Mock).mock.calls.map((c) => c[0])).not.toContain('Submission Required');
  });

  it('a raw database error never reaches the poster (POS-15)', async () => {
    mockApproveAndRelease.mockRejectedValue(
      Object.assign(new Error('new row violates row-level security policy for table "completion_submissions"'), {
        code: '42501',
      })
    );
    await confirmRelease();
    await waitFor(() => expect(lastAlert().title).toBe('Something went wrong'));
    expect(lastAlert().message).not.toMatch(/row-level security|completion_submissions/);
  });

  it('release went through but approval did not record: says the payment was sent', async () => {
    const err = new Error(
      "The payment was released, but we couldn't mark the work approved. Refresh the job to check before trying again."
    );
    err.name = 'ApprovalNotRecordedError';
    mockApproveAndRelease.mockRejectedValue(err);
    await confirmRelease();
    await waitFor(() => expect(lastAlert().title).toBe('Payment sent'));
    expect(lastAlert().message).toMatch(/payment was released/);
  });

  it('a release that is not confirmed is not called a failure', async () => {
    mockApproveAndRelease.mockResolvedValue(false);
    await confirmRelease();
    await waitFor(() => expect(lastAlert().title).toBe('Payment not confirmed'));
    expect(lastAlert().message).not.toMatch(/Failed to release/);
  });
});
