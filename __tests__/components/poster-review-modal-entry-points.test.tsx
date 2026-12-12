/**
 * Senior-first poster audit (2026-11-14), fixes 3 and 6: the job page now
 * opens PosterReviewModal for both the completion review and "Leave a review".
 *
 *  - Review (fix 3): opening it releases nothing. It opens straight on the
 *    design's review screen (I), "Is the job finished?", with the helper's
 *    note and the irreversible consequence; the old "Review Submission" view
 *    no longer comes first. Its "Approve and pay $X" button pays out in one
 *    tap; approveAndRelease runs only from that button, once.
 *  - startOnRating (fix 6): opens straight on the rating step, even for a
 *    completed job with no submission row (the payout screen's toggle can
 *    complete one without it). It submits through completionService.submitRating
 *    and never reaches approval or payout.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AccessibilityInfo, Alert } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockGetSubmissionForReview = jest.fn();
const mockSubmitRating = jest.fn();
const mockApproveAndRelease = jest.fn();
const mockHasRated = jest.fn();

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ releaseFunds: jest.fn() }) }));
jest.mock('../../lib/haptic-feedback', () => ({ useHapticFeedback: () => ({ triggerHaptic: jest.fn() }) }));
jest.mock('../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../../lib/services/completion-approval', () => ({
  approveAndRelease: (...a: unknown[]) => mockApproveAndRelease(...a),
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: {
    getSubmissionForReview: (...a: unknown[]) => mockGetSubmissionForReview(...a),
    submitRating: (...a: unknown[]) => mockSubmitRating(...a),
    approveSubmission: jest.fn(),
    requestRevision: jest.fn(),
  },
}));
jest.mock('../../lib/services/ratings', () => ({
  ratingsService: {
    hasRated: (...a: unknown[]) => mockHasRated(...a),
    getAggregatedStats: jest.fn().mockResolvedValue({ averageRating: 0, ratingCount: 0 }),
  },
}));
jest.mock('lib/services/userProfile', () => ({
  userProfileService: { getProfile: jest.fn().mockResolvedValue({ id: 'hunter-1', username: 'ana_hunts' }) },
}));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'poster-1' }));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/ui/rating-stars', () => {
  const { Text, TouchableOpacity } = require('react-native');
  return {
    RatingStars: ({ onRatingChange }: { onRatingChange: (n: number) => void }) => (
      <TouchableOpacity accessibilityLabel="Give 5 stars" onPress={() => onRatingChange(5)}>
        <Text>stars</Text>
      </TouchableOpacity>
    ),
  };
});

import { PosterReviewModal } from '../../components/poster-review-modal';
import { completionService } from '../../lib/services/completion-service';

const PENDING = {
  id: 's1',
  bounty_id: 'b1',
  hunter_id: 'hunter-1',
  status: 'pending',
  message: 'All cleared out.',
  proof_items: [],
  submitted_at: new Date().toISOString(),
};

function renderModal(
  props: Partial<React.ComponentProps<typeof PosterReviewModal>> = {},
  options: { createNodeMock?: (element: { props: { children?: React.ReactNode } }) => unknown } = {}
) {
  return render(
    <PosterReviewModal
      visible
      bountyId="b1"
      hunterId="hunter-1"
      hunterName="ana_hunts"
      bountyAmount={60}
      isForHonor={false}
      architecture="v1"
      onClose={jest.fn()}
      onComplete={jest.fn()}
      {...props}
    />,
    options
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockHasRated.mockResolvedValue(false);
  mockSubmitRating.mockResolvedValue(undefined);
});

describe('PosterReviewModal from the job page', () => {
  it('review: opens straight on "Is the job finished?" and releases nothing', async () => {
    mockGetSubmissionForReview.mockResolvedValue(PENDING);
    renderModal();
    expect(await screen.findByText('Is the job finished?')).toBeTruthy();
    expect(mockGetSubmissionForReview).toHaveBeenCalledWith('b1', 'hunter-1');
    // The old "Review Submission" view is gone, not shown first.
    expect(screen.queryByText('Proceed to Payout')).toBeNull();
    expect(screen.queryByText('Review Submission')).toBeNull();
    expect(screen.getByTestId('review-note')).toBeTruthy();
    expect(screen.getByText('“All cleared out.”')).toBeTruthy();
    expect(screen.getByText("This can't be undone")).toBeTruthy();
    expect(screen.getByLabelText('Approve and pay ana_hunts $60')).toBeTruthy();
    expect(screen.queryByLabelText('Yes, pay ana_hunts $60')).toBeNull();
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });

  it('startOnRating: opens on the rating step even with no submission, and submits the rating once', async () => {
    mockGetSubmissionForReview.mockResolvedValue(null);
    const onComplete = jest.fn();
    renderModal({ startOnRating: true, onComplete });
    expect(await screen.findByText('Rate ana_hunts')).toBeTruthy();
    expect(screen.queryByText('No submission yet')).toBeNull();
    expect(screen.queryByLabelText('Approve and pay ana_hunts $60')).toBeNull();
    expect(screen.queryByLabelText('Yes, pay ana_hunts $60')).toBeNull();

    fireEvent.press(screen.getByLabelText('Give 5 stars'));
    await act(async () => {
      fireEvent.press(screen.getByText('Submit review'));
    });
    await waitFor(() => expect(mockSubmitRating).toHaveBeenCalledTimes(1));
    expect(mockSubmitRating.mock.calls[0][0]).toEqual(
      expect.objectContaining({ bounty_id: 'b1', to_user_id: 'hunter-1', rating: 5 })
    );
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });

  it('startOnRating keeps "Skip for now"', async () => {
    mockGetSubmissionForReview.mockResolvedValue(null);
    const onClose = jest.fn();
    renderModal({ startOnRating: true, onClose });
    fireEvent.press(await screen.findByLabelText('Skip rating for now'));
    expect(onClose).toHaveBeenCalled();
    expect(mockSubmitRating).not.toHaveBeenCalled();
  });

  it('without startOnRating and no submission, it is unchanged ("No submission yet")', async () => {
    mockGetSubmissionForReview.mockResolvedValue(null);
    renderModal();
    expect(await screen.findByText('No submission yet')).toBeTruthy();
    expect(screen.queryByText('Rate ana_hunts')).toBeNull();
  });
});

/**
 * Approve and pay: one tap (one double tap under VoiceOver/TalkBack). Found
 * by accessibility label, as a screen reader finds it.
 */
async function approveAndPay(amount = 'ana_hunts $60') {
  await act(async () => {
    fireEvent.press(screen.getByLabelText(`Approve and pay ${amount}`));
  });
}

async function openPayoutStep() {
  await screen.findByText('Is the job finished?');
}

function lastAlertCall(): [string, string, any[]] {
  const calls = (Alert.alert as jest.Mock).mock.calls;
  const [title, message, buttons] = calls[calls.length - 1];
  return [title, message, buttons ?? []];
}

describe('QA pass 2: accessibility and failure states (2026-11-15)', () => {
  beforeEach(() => {
    mockGetSubmissionForReview.mockResolvedValue(PENDING);
  });

  it('approve-and-pay is one labelled button that releases, exactly once', async () => {
    mockApproveAndRelease.mockResolvedValue(true);
    renderModal();
    await openPayoutStep();

    const approve = screen.getByLabelText('Approve and pay ana_hunts $60');
    expect(approve.props.accessibilityRole).toBe('button');
    expect(approve.props.accessibilityHint).toBe("Pays now. This can't be undone.");
    expect(approve.props.accessibilityHint).not.toMatch(/drag|slide|swipe/i);
    expect(approve.props.accessibilityActions).toBeUndefined();
    expect(screen.queryByLabelText(/^Yes, pay/)).toBeNull();

    await act(async () => {
      fireEvent.press(approve);
    });
    await waitFor(() => expect(mockApproveAndRelease).toHaveBeenCalledTimes(1));
    expect(mockApproveAndRelease.mock.calls[0][0]).toEqual(
      expect.objectContaining({ bountyId: 'b1', hunterId: 'hunter-1', amount: 60, isForHonor: false })
    );
  });

  it('a double tap on "Approve and pay" releases once, and the button is disabled while it is in flight', async () => {
    let resolveRelease: (ok: boolean) => void = () => {};
    mockApproveAndRelease.mockReturnValue(new Promise<boolean>(r => { resolveRelease = r; }));
    renderModal();
    await openPayoutStep();
    // Both taps inside one render, before the button re-renders as disabled.
    const approve = screen.getByLabelText('Approve and pay ana_hunts $60');
    act(() => {
      fireEvent.press(approve);
      fireEvent.press(approve);
    });
    const busy = screen.getByLabelText('Sending payment');
    expect(busy.props.disabled).toBe(true);
    expect(busy.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true, busy: true }));
    fireEvent.press(busy);
    await act(async () => {
      resolveRelease(true);
    });
    expect(mockApproveAndRelease).toHaveBeenCalledTimes(1);
  });

  it('a confirmed v1/v2 release says so on the rating step; v3 says it is being processed', async () => {
    mockApproveAndRelease.mockResolvedValue(true);
    const { unmount } = renderModal({ architecture: 'v1' });
    await openPayoutStep();
    await approveAndPay();
    expect(await screen.findByTestId('review-approved-banner')).toBeTruthy();
    expect(screen.getByText('Work approved. $60.00 has been released to ana_hunts.')).toBeTruthy();
    unmount();

    renderModal({ architecture: 'v3' });
    await openPayoutStep();
    await approveAndPay();
    expect(
      await screen.findByText('Work approved. Your $60.00 payment to ana_hunts is being processed.')
    ).toBeTruthy();
  });

  it('an unconfirmed release never says "approved" or "nothing was paid", and stays on the confirm step', async () => {
    mockApproveAndRelease.mockResolvedValue(false);
    const onComplete = jest.fn();
    renderModal({ onComplete });
    await openPayoutStep();
    await approveAndPay();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    const [title, message] = lastAlertCall();
    expect(title).toBe('Payment not confirmed');
    expect(message).not.toMatch(/approved/i);
    expect(message).not.toMatch(/nothing was (paid|charged)/i);
    expect(message).toMatch(/check the job's Payment section/);
    expect(screen.getByText('Is the job finished?')).toBeTruthy();
    expect(screen.queryByTestId('review-approved-banner')).toBeNull();
    // Back to the button, enabled again, so a retry is a deliberate tap.
    expect(screen.getByLabelText('Approve and pay ana_hunts $60').props.disabled).toBe(false);
    expect(mockApproveAndRelease).toHaveBeenCalledTimes(1);
    // Closing after a failure is a plain close, not "done".
    fireEvent.press(screen.getByLabelText('Close'));
    expect(onComplete).not.toHaveBeenCalled();
  });

  it('a release error with a reason shows the reason', async () => {
    mockApproveAndRelease.mockRejectedValue(new Error('Your session expired. Sign in again.'));
    renderModal();
    await openPayoutStep();
    await approveAndPay();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    const [title, message] = lastAlertCall();
    expect(title).toBe('Payment not confirmed');
    expect(message).toContain('Your session expired. Sign in again.');
  });

  it('a raw database error is never shown as the reason (POS-15)', async () => {
    mockApproveAndRelease.mockRejectedValue(
      Object.assign(new Error('new row violates row-level security policy for table "completion_submissions"'), {
        code: '42501',
      })
    );
    renderModal();
    await openPayoutStep();
    await approveAndPay();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    const [, message] = lastAlertCall();
    expect(message).not.toMatch(/row-level security|completion_submissions/);
  });

  it('release went through but approval did not record: says the payment was sent', async () => {
    const err = new Error(
      "The payment was released, but we couldn't mark the work approved. Refresh the job to check before trying again."
    );
    err.name = 'ApprovalNotRecordedError';
    mockApproveAndRelease.mockRejectedValue(err);
    renderModal();
    await openPayoutStep();
    await approveAndPay();
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    const [title, message] = lastAlertCall();
    expect(title).toBe('Payment sent');
    expect(message).not.toMatch(/not confirmed/i);
  });

  it('closing the sheet after an approval tells the caller to refresh', async () => {
    mockApproveAndRelease.mockResolvedValue(true);
    const onClose = jest.fn();
    const onComplete = jest.fn();
    renderModal({ onClose, onComplete });
    await openPayoutStep();
    await approveAndPay();
    await screen.findByTestId('review-approved-banner');
    fireEvent.press(screen.getByLabelText('Close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('a failed load says so with a retry, never "No submission yet"', async () => {
    mockGetSubmissionForReview.mockReset();
    mockGetSubmissionForReview.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(PENDING);
    renderModal();
    expect(await screen.findByText("Couldn't load the submitted work")).toBeTruthy();
    expect(screen.queryByText('No submission yet')).toBeNull();
    expect(screen.queryByText('Is the job finished?')).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByText('Try again'));
    });
    expect(await screen.findByText('Is the job finished?')).toBeTruthy();
    expect(mockGetSubmissionForReview).toHaveBeenNthCalledWith(1, 'b1', 'hunter-1');
    expect(mockGetSubmissionForReview).toHaveBeenNthCalledWith(2, 'b1', 'hunter-1');
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });

  it('the rating-only sheet ignores a failed submission load', async () => {
    mockGetSubmissionForReview.mockRejectedValue(new Error('offline'));
    renderModal({ startOnRating: true });
    expect(await screen.findByText('Rate ana_hunts')).toBeTruthy();
    expect(screen.queryByText("Couldn't load the submitted work")).toBeNull();
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(screen.getByText('Leave a review')).toBeTruthy();
  });

  it('a failed review save keeps the form and offers "Try again", which resends', async () => {
    mockGetSubmissionForReview.mockResolvedValue(null);
    mockSubmitRating.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(undefined);
    const onClose = jest.fn();
    renderModal({ startOnRating: true, onClose });
    fireEvent.press(await screen.findByLabelText('Give 5 stars'));
    await act(async () => {
      fireEvent.press(screen.getByText('Submit review'));
    });
    await waitFor(() => expect(Alert.alert).toHaveBeenCalled());
    const [title, message, buttons] = lastAlertCall();
    expect(title).toBe("Couldn't save your review");
    expect(message).toBe('Your review was not saved. Check your connection and try again.');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Rate ana_hunts')).toBeTruthy();
    await act(async () => {
      buttons.find((b: any) => b.text === 'Try again').onPress();
    });
    await waitFor(() => expect(mockSubmitRating).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('Thanks, your rating was saved')).toBeTruthy();
  });

  // Whole-Job Test rerun (2026-11-29): "Submit review does nothing" on web.
  // The thanks was an Alert, which react-native-web drops; it is in the sheet now.
  it('a saved review says so in the sheet, claims nothing about payment, and Done closes it', async () => {
    mockGetSubmissionForReview.mockResolvedValue(null);
    const onClose = jest.fn();
    const onComplete = jest.fn();
    renderModal({ startOnRating: true, onClose, onComplete });
    fireEvent.press(await screen.findByLabelText('Give 5 stars'));
    await act(async () => {
      fireEvent.press(screen.getByText('Submit review'));
    });
    expect(await screen.findByText('Thanks, your rating was saved')).toBeTruthy();
    const message = screen.getByText('You gave ana_hunts 5 stars.');
    expect(String(message.props.children)).not.toMatch(/payment|released/i);
    expect(Alert.alert).not.toHaveBeenCalled();
    expect(screen.queryByText('Submit review')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('rating-saved-done'));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({ ratingOffered: true });
  });

  it('a double tap on "Submit review" sends one review', async () => {
    mockGetSubmissionForReview.mockResolvedValue(null);
    let resolveRating: () => void = () => {};
    mockSubmitRating.mockReturnValue(new Promise<void>(r => { resolveRating = r; }));
    renderModal({ startOnRating: true });
    fireEvent.press(await screen.findByLabelText('Give 5 stars'));
    // Both taps inside one render, before the button re-renders as disabled.
    const submit = screen.getByLabelText('Submit review');
    act(() => {
      fireEvent.press(submit);
      fireEvent.press(submit);
    });
    await act(async () => {
      resolveRating();
    });
    expect(mockSubmitRating).toHaveBeenCalledTimes(1);
  });

  it('"Submit review" is announced as disabled until a star is chosen', async () => {
    mockGetSubmissionForReview.mockResolvedValue(null);
    renderModal({ startOnRating: true });
    const submit = await screen.findByLabelText('Submit review');
    expect(submit.props.accessibilityState).toEqual(expect.objectContaining({ disabled: true }));
    expect(submit.props.accessibilityHint).toBe('Choose a star rating first');
  });

  it('for-honor jobs "mark complete", never "pay"', async () => {
    mockApproveAndRelease.mockResolvedValue(true);
    renderModal({ isForHonor: true, bountyAmount: 0 });
    await openPayoutStep();
    expect(screen.queryByLabelText(/pay/i)).toBeNull();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Approve and mark complete'));
    });
    await waitFor(() => expect(mockApproveAndRelease).toHaveBeenCalledTimes(1));
    expect(mockApproveAndRelease.mock.calls[0][0]).toEqual(expect.objectContaining({ isForHonor: true }));
  });

  it('Android back on the review closes the sheet without paying', async () => {
    const onClose = jest.fn();
    renderModal({ onClose });
    await openPayoutStep();
    const { Modal } = require('react-native');
    await act(async () => {
      screen.UNSAFE_getByType(Modal).props.onRequestClose();
    });
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });

  it('"Something isn\'t finished" asks for changes, and back returns to the review', async () => {
    renderModal();
    await openPayoutStep();
    fireEvent.press(screen.getByTestId('approve-something-unfinished'));
    expect(screen.getByText('What still needs doing?')).toBeTruthy();
    expect(screen.queryByText('Is the job finished?')).toBeNull();
    fireEvent.press(screen.getByLabelText('Back to previous step'));
    expect(screen.getByText('Is the job finished?')).toBeTruthy();
    expect(mockApproveAndRelease).not.toHaveBeenCalled();
  });

  describe('asking for a fix (golden-path experience audit 2026-12-11)', () => {
    async function openFixForm(props: Partial<React.ComponentProps<typeof PosterReviewModal>> = {}) {
      renderModal(props);
      await openPayoutStep();
      fireEvent.press(screen.getByTestId('approve-something-unfinished'));
    }

    it('says the money stays held, in plain words, and never "feedback" or "revision"', async () => {
      await openFixForm();
      expect(screen.getByText("Something isn't finished")).toBeTruthy();
      expect(
        screen.getByText("Tell ana_hunts what to fix. They'll send the work again, and your $60 stays with Bounty until you approve.")
      ).toBeTruthy();
      expect(screen.getByLabelText('Send to ana_hunts')).toBeTruthy();
      expect(screen.queryByText(/feedback|revision|request changes/i)).toBeNull();
    });

    it('a for-honor job is not told about money', async () => {
      await openFixForm({ isForHonor: true, bountyAmount: 0 });
      expect(screen.getByText("Tell ana_hunts what to fix. They'll send the work again when it's done.")).toBeTruthy();
      expect(screen.queryByText(/stays with Bounty/)).toBeNull();
    });

    it('Cancel and Send share the row instead of Send taking all of it', async () => {
      await openFixForm();
      // Later entries win, as in React Native (this suite's StyleSheet.flatten
      // doesn't merge arrays).
      const merged = (style: unknown) => Object.assign({}, ...[style].flat(Infinity).filter(Boolean));
      const cancel = merged(screen.getByTestId('revision-cancel').props.style);
      const send = merged(screen.getByTestId('revision-send').props.style);
      expect(cancel.flex).toBe(1);
      expect(send.flex).toBe(1);
      expect(send.width).not.toBe('100%');
    });

    it('an empty message asks for one and sends nothing', async () => {
      await openFixForm();
      fireEvent.press(screen.getByTestId('revision-send'));
      const [title, message] = lastAlertCall();
      expect(title).toBe('Say what still needs doing');
      expect(message).toBe('Write a sentence or two so ana_hunts knows what to fix.');
      expect(completionService.requestRevision).not.toHaveBeenCalled();
    });

    it('once sent, says who has it and that the money is still held', async () => {
      (completionService.requestRevision as jest.Mock).mockResolvedValueOnce(undefined);
      await openFixForm();
      fireEvent.changeText(screen.getByLabelText('What still needs doing, for ana_hunts'), 'The couch is still on the porch.');
      await act(async () => {
        fireEvent.press(screen.getByTestId('revision-send'));
      });
      await waitFor(() => expect(completionService.requestRevision).toHaveBeenCalledWith(expect.any(String), 'The couch is still on the porch.'));
      const [title, message] = lastAlertCall();
      expect(title).toBe('Sent to ana_hunts');
      expect(message).toBe('ana_hunts will fix it and send the work again. Your $60 stays with Bounty until you approve.');
    });
  });
});

describe('No other screen shows before the review (2026-11-23)', () => {
  const baseProps = {
    bountyId: 'b1',
    hunterId: 'hunter-1',
    hunterName: 'ana_hunts',
    bountyAmount: 60,
    isForHonor: false,
    architecture: 'v1' as const,
    onClose: jest.fn(),
    onComplete: jest.fn(),
  };

  it('the photos and files the helper sent are on the review screen itself', async () => {
    mockGetSubmissionForReview.mockResolvedValue({
      ...PENDING,
      proof_items: [
        { id: 'p1', type: 'image', name: 'Empty garage', url: 'https://example.test/a.jpg' },
        { id: 'f1', type: 'file', name: 'receipt.pdf', url: 'https://example.test/r.pdf', size: 2048 },
      ],
    });
    renderModal();
    expect(await screen.findByText('Is the job finished?')).toBeTruthy();
    expect(screen.getByTestId('review-proof-photos')).toBeTruthy();
    expect(screen.getByLabelText('Empty garage')).toBeTruthy();
    expect(screen.getByLabelText('View attachment receipt.pdf')).toBeTruthy();
  });

  it('approved work that still needs a rating opens on the rating step, with nothing in between', async () => {
    let resolveRated: (v: boolean) => void = () => {};
    mockHasRated.mockReturnValue(new Promise<boolean>((r) => { resolveRated = r; }));
    mockGetSubmissionForReview.mockResolvedValue({ ...PENDING, status: 'approved' });
    renderModal();
    // While the rating check is in flight, the sheet is still loading.
    await waitFor(() => expect(mockHasRated).toHaveBeenCalledWith('poster-1', 'b1', 'hunter-1'));
    expect(screen.getByText('Loading the submitted work…')).toBeTruthy();
    expect(screen.queryByText('Is the job finished?')).toBeNull();
    expect(screen.queryByText('You already approved this work')).toBeNull();
    await act(async () => {
      resolveRated(false);
    });
    expect(await screen.findByText('Rate ana_hunts')).toBeTruthy();
    expect(screen.queryByLabelText(/Approve and pay/)).toBeNull();
  });

  it('approved and already rated: says so, and offers no payment', async () => {
    mockHasRated.mockResolvedValue(true);
    mockGetSubmissionForReview.mockResolvedValue({ ...PENDING, status: 'approved' });
    renderModal();
    expect(await screen.findByText('You already approved this work')).toBeTruthy();
    expect(screen.queryByLabelText(/Approve and pay/)).toBeNull();
    expect(screen.queryByText('Rate ana_hunts')).toBeNull();
  });

  it('work sent back for a change offers no payment', async () => {
    mockGetSubmissionForReview.mockResolvedValue({ ...PENDING, status: 'revision_requested' });
    renderModal();
    expect(await screen.findByText('You asked ana_hunts for a change')).toBeTruthy();
    expect(screen.queryByLabelText(/Approve and pay/)).toBeNull();
  });

  it('reopening starts on the loading state, not on the last opening', async () => {
    mockGetSubmissionForReview.mockResolvedValue(PENDING);
    const view = render(<PosterReviewModal visible {...baseProps} />);
    expect(await screen.findByText('Is the job finished?')).toBeTruthy();
    view.rerender(<PosterReviewModal visible={false} {...baseProps} />);

    let resolveLoad: (v: unknown) => void = () => {};
    mockGetSubmissionForReview.mockReturnValue(new Promise((r) => { resolveLoad = r; }));
    view.rerender(<PosterReviewModal visible {...baseProps} />);
    expect(screen.getByText('Loading the submitted work…')).toBeTruthy();
    expect(screen.queryByText('No submission yet')).toBeNull();
    expect(screen.queryByText('Is the job finished?')).toBeNull();
    await act(async () => {
      resolveLoad(PENDING);
    });
    expect(await screen.findByText('Is the job finished?')).toBeTruthy();
  });
});
