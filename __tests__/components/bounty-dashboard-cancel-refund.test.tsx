/**
 * SBA-10 (4): the poster's bounty screen offers "Cancel and refund" next to
 * "Edit details" on an open bounty nobody has been hired for, confirms in the
 * app with the amount and where it goes, and runs the shared refund-then-delete
 * path (lib/services/bounty-cancel-refund.ts).
 *
 * 2026-10-27 regression: both actions sat behind the status panel's collapsed
 * "More actions", so posters could not find them. They now render in the hero
 * card's Manage row without any disclosure.
 *
 * 2026-11-15 (senior-first audit, fix 8): the label now follows the server's
 * answer to "was anything charged?" (planCancelRefund, read on load). These
 * cases have money held, so it reads "Cancel and refund"; the unfunded
 * "Take this job down" wording is covered in bounty-dashboard-senior-fixes.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';
import { resolveBountyLifecycle } from '../../lib/utils/bounty-lifecycle';
import { darkTheme } from '../../lib/themes/darkTheme';
import { lightTheme } from '../../lib/themes/lightTheme';

let mockTheme: any = lightTheme;
let mockBounty: any;
let mockApplicationCount = 0;
let mockRole: 'poster' | 'hunter' = 'poster';
let mockParams: Record<string, string> = { bountyId: 'b1' };
const mockRefresh = jest.fn();
const mockPlan = jest.fn();
const mockCancel = jest.fn();
const mockMarkRemoved = jest.fn();
const mockRefundEscrow = jest.fn();
const mockBack = jest.fn();
let mockCanGoBack = true;
const mockToast = jest.fn();
let mockEditor: { onClose: () => void; onSave: (u: object) => Promise<void> };
const mockReplace = jest.fn();

jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../lib/toast', () => ({ showToast: (...a: unknown[]) => mockToast(...a) }));
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({ push: jest.fn(), replace: mockReplace, back: mockBack, canGoBack: () => mockCanGoBack }),
  // The first focus only; returning to the page is covered in
  // bounty-dashboard-senior-fixes.test.tsx.
  useFocusEffect: (cb: () => void) => {
    const { useEffect } = require('react');
    useEffect(() => cb(), [cb]);
  },
}));
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');
  return {
    SafeAreaView: View,
    useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  };
});
jest.mock('../../lib/themes/AppThemeContext', () => ({
  useAppThemeContext: () => ({ theme: mockTheme }),
}));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ session: { user: { id: 'poster-1' } }, isLoading: false }),
}));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ refundEscrow: mockRefundEscrow }) }));
jest.mock('../../lib/utils/bounty-visibility', () => ({
  markBountyRemovedLocally: (...a: unknown[]) => mockMarkRemoved(...a),
}));
jest.mock('../../lib/services/bounty-cancel-refund', () => {
  const actual = jest.requireActual('../../lib/services/bounty-cancel-refund');
  return {
    ...actual,
    planCancelRefund: (...a: unknown[]) => mockPlan(...a),
    cancelAndRefundBounty: (...a: unknown[]) => mockCancel(...a),
  };
});
jest.mock('../../hooks/useBountyLifecycle', () => ({
  useBountyLifecycle: () => ({
    bounty: mockBounty,
    role: mockRole,
    state: resolveBountyLifecycle({
      bounty: mockBounty,
      role: mockRole,
      applicationCount: mockApplicationCount,
    }),
    otherParty: { id: null, name: null, avatar: null },
    applicationCount: mockApplicationCount,
    submission: null,
    isLoading: false,
    error: null,
    notFound: false,
    refresh: mockRefresh,
  }),
}));
jest.mock('../../lib/services/message-service', () => ({
  messageService: { getOrCreateConversation: jest.fn() },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn().mockResolvedValue([]) },
}));
// Mounted for completion review / rating; covered in its own suites.
jest.mock('../../components/poster-review-modal', () => ({ PosterReviewModal: () => null }));
// The editor itself is covered elsewhere; here only whether it opens matters.
jest.mock('../../components/edit-posting-modal', () => {
  const { Text } = require('react-native');
  return {
    EditPostingModal: (p: { visible: boolean } & typeof mockEditor) => {
      mockEditor = p;
      return p.visible ? <Text>edit-modal-open</Text> : null;
    },
  };
});

// ── Focus-first workspace dependencies (app/postings/[bountyId]) ──────────
// The workspace mounts the job thread's pay gate and accept/reject hooks for
// stage D, and reads the pair's conversation and the problem records. None
// of that is under test here, so they are inert.
jest.mock('../../components/accept-funding-gate', () => ({ AcceptFundingGate: () => null }));
jest.mock('../../hooks/useAcceptFunding', () => ({
  useAcceptFunding: () => ({ gate: { active: false }, ensureFunded: jest.fn(), handleAcceptFailure: jest.fn() }),
}));
jest.mock('../../hooks/useAcceptRequest', () => ({ useAcceptRequest: () => ({ handleAcceptRequest: jest.fn() }) }));
jest.mock('../../hooks/useRejectRequest', () => ({ useRejectRequest: () => ({ handleRejectRequest: jest.fn() }) }));
jest.mock('../../hooks/useRequestExpiryPolicy', () => ({
  useRequestExpiryPolicy: () => ({ expiryHours: 72, interactedExpiryHours: 168 }),
}));
// No payment left confirming (E.3); the page waits for this answer (E2E-01).
jest.mock('../../hooks/useUnresolvedDeposit', () => ({
  useUnresolvedDeposit: () => ({ record: null, check: jest.fn(), checked: true }),
}));
// The hire banner reads device storage; nothing stored here (E2E-05).
jest.mock('../../hooks/useHireBanner', () => ({
  useHireBanner: () => ({ name: null, ready: true, show: jest.fn(), dismiss: jest.fn() }),
}));
// The event-log story read failed: the page tells the story from timestamps, as before.
jest.mock('../../hooks/useJobStory', () => ({ useJobStory: () => ({ rows: [], status: 'failed', reload: jest.fn() }) }));
jest.mock('../../hooks/useJobWorkspaceData', () => ({
  useJobConversation: () => ({ conversationId: null, lastFromOther: null, awaitingReplySince: null, messages: [], messagesKnown: true, loaded: true, reload: jest.fn() }),
  usePendingApplicants: () => ({ applicants: [], loaded: true, ready: true, reload: jest.fn() }),
  useHireTime: () => ({ at: null, loaded: true }),
  useClosedOffers: () => ({ names: [], ready: true }),
  useJobProblemRecords: () => ({ cancellation: null, dispute: null }),
}));
jest.mock('../../lib/services/focus-analytics', () => ({ trackWorkspacePrimaryTapped: jest.fn(), trackJobWorkspaceViewed: jest.fn() }));
jest.mock('../../lib/my-jobs/side-labels-store', () => ({ useWorksBothSides: () => false }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));
// #1049: the add-only save. canAddBountyDetails and the length/contact checks are real.
const mockAddBountyDetails = jest.fn();
jest.mock('../../lib/services/bounty-add-details', () => ({
  ...jest.requireActual('../../lib/services/bounty-add-details'),
  addBountyDetails: (...a: unknown[]) => mockAddBountyDetails(...a),
}));

import BountyDashboard from '../../app/postings/[bountyId]/index';

/** The buttons of the most recent Alert.alert call. */
function lastAlert(): { title: string; message: string; buttons: any[] } {
  // The designed confirmation (J.4) when it's showing, read like an alert.
  const dialog = screen.queryByTestId('confirm-dialog');
  if (dialog) {
    const text = (id: string) => {
      const node = screen.queryByTestId(id);
      if (!node) return '';
      const out: string[] = [];
      const walk = (n: any) => (typeof n === 'string' ? out.push(n) : (n?.children ?? []).forEach(walk));
      walk(node);
      return out.join(' ');
    };
    const yes = screen.getByTestId('confirm-dialog-yes');
    const no = screen.getByTestId('confirm-dialog-no');
    const all = text('confirm-dialog');
    return {
      title: text('confirm-dialog-title') || all,
      message: all,
      buttons: [
        { text: text('confirm-dialog-no').trim(), style: 'cancel', onPress: () => fireEvent.press(no) },
        { text: text('confirm-dialog-yes').trim(), style: 'destructive', onPress: () => fireEvent.press(yes) },
      ] as any[],
    };
  }
  const calls = (Alert.alert as jest.Mock).mock.calls;
  const [title, message, buttons] = calls[calls.length - 1];
  return { title, message, buttons: buttons ?? [] };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockTheme = lightTheme;
  mockApplicationCount = 0;
  mockRole = 'poster';
  mockParams = { bountyId: 'b1' };
  mockBounty = {
    id: 'b1',
    title: 'Fix a fence',
    description: 'Two broken panels.',
    amount: 40,
    is_for_honor: false,
    status: 'open',
    accepted_by: null,
    poster_id: 'poster-1',
    created_at: new Date().toISOString(),
  };
  mockPlan.mockResolvedValue({ refundAmount: 40, destination: 'wallet' });
  mockCancel.mockResolvedValue({ refundAmount: 40, destination: 'wallet' });
});

afterEach(() => {
  (Alert.alert as jest.Mock).mockRestore?.();
});


/**
 * Edit and take-down sit under the workspace's collapsed "Other options"
 * (Focus-first handoff). Opens it when it is there; a no-op when the job
 * offers neither, so "not offered" assertions still see nothing.
 */
function openOtherOptions() {
  const toggle = screen.queryByTestId('bounty-manage-actions-toggle');
  if (toggle) fireEvent.press(toggle);
}

describe('BountyDashboard — Cancel and refund', () => {
  it.each([
    ['light', lightTheme],
    ['dark', darkTheme],
  ])('sits next to Edit details on an open, unhired bounty, with no disclosure to open (%s theme)', async (_n, theme) => {
    mockTheme = theme;
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.getByTestId('bounty-manage-actions')).toBeTruthy();
    expect(screen.getByLabelText('Edit job details')).toBeTruthy();
    expect(await screen.findByLabelText('Cancel and refund')).toBeTruthy();
    // Not duplicated under the status panel's "More actions".
    if (screen.queryByLabelText('More actions')) fireEvent.press(screen.getByLabelText('More actions'));
    expect(screen.getAllByLabelText('Edit job details')).toHaveLength(1);
    expect(screen.getAllByLabelText('Cancel and refund')).toHaveLength(1);
  });

  it('Edit details opens the editor while nobody has applied', () => {
    render(<BountyDashboard />);
    openOtherOptions();
    fireEvent.press(screen.getByLabelText('Edit job details'));
    expect(screen.getByText('edit-modal-open')).toBeTruthy();
  });

  it('is still offered once hunters have applied; Edit becomes "Add details" (#1049)', async () => {
    mockApplicationCount = 2;
    render(<BountyDashboard />);
    openOtherOptions();
    expect(await screen.findByLabelText('Cancel and refund')).toBeTruthy();
    // The terms they applied on can't be rewritten: no full editor.
    expect(screen.queryByLabelText('Edit job details')).toBeNull();
    fireEvent.press(screen.getByLabelText('Add details'));
    expect(screen.queryByText('edit-modal-open')).toBeNull();
    expect(screen.getByTestId('add-details-sheet')).toBeTruthy();
    expect(screen.getByText(/The price, place and time stay the same/)).toBeTruthy();
  });

  it('Add details saves only the addition, then shows it and closes the sheet', async () => {
    mockApplicationCount = 2;
    mockAddBountyDetails.mockResolvedValue({});
    render(<BountyDashboard />);
    openOtherOptions();
    fireEvent.press(screen.getByLabelText('Add details'));
    fireEvent.changeText(screen.getByTestId('add-details-input'), '  The trailer is 14 feet long.  ');
    await act(async () => {
      fireEvent.press(screen.getByTestId('add-details-save'));
    });
    expect(mockAddBountyDetails).toHaveBeenCalledWith('b1', 'The trailer is 14 feet long.');
    expect(mockRefresh).toHaveBeenCalled();
    expect(screen.queryByTestId('add-details-sheet')).toBeNull();
    expect(screen.getByText('Added to your job details.')).toBeTruthy();
  });

  it('Add details refuses contact details in the sheet without saving', async () => {
    mockApplicationCount = 1;
    render(<BountyDashboard />);
    openOtherOptions();
    fireEvent.press(screen.getByLabelText('Add details'));
    fireEvent.changeText(screen.getByTestId('add-details-input'), 'Text me at 555-123-4567');
    await act(async () => {
      fireEvent.press(screen.getByTestId('add-details-save'));
    });
    expect(mockAddBountyDetails).not.toHaveBeenCalled();
    expect(screen.getByTestId('add-details-error')).toBeTruthy();
    expect(screen.getByTestId('add-details-sheet')).toBeTruthy();
  });

  it('a refused save keeps the sheet open and says why', async () => {
    mockApplicationCount = 1;
    mockAddBountyDetails.mockRejectedValue(new Error("This job has ended, so its details can't change now."));
    render(<BountyDashboard />);
    openOtherOptions();
    fireEvent.press(screen.getByLabelText('Add details'));
    fireEvent.changeText(screen.getByTestId('add-details-input'), 'More details.');
    await act(async () => {
      fireEvent.press(screen.getByTestId('add-details-save'));
    });
    expect(screen.getByTestId('add-details-sheet')).toBeTruthy();
    expect(screen.getByTestId('add-details-error')).toBeTruthy();
  });

  it('?openEdit=true opens the editor on an editable bounty', () => {
    mockParams = { bountyId: 'b1', openEdit: 'true' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.getByText('edit-modal-open')).toBeTruthy();
  });

  it('?openEdit=true opens "Add details", never the editor, over a hired bounty', () => {
    mockParams = { bountyId: 'b1', openEdit: 'true' };
    mockBounty = { ...mockBounty, status: 'in_progress', accepted_by: 'hunter-1' };
    render(<BountyDashboard />);
    expect(screen.queryByText('edit-modal-open')).toBeNull();
    expect(screen.getByTestId('add-details-sheet')).toBeTruthy();
  });

  it('?openEdit=true on an ended bounty explains instead of opening anything', () => {
    mockParams = { bountyId: 'b1', openEdit: 'true' };
    mockBounty = { ...mockBounty, status: 'completed', accepted_by: 'hunter-1' };
    render(<BountyDashboard />);
    expect(screen.queryByText('edit-modal-open')).toBeNull();
    expect(screen.queryByTestId('add-details-sheet')).toBeNull();
    expect(lastAlert().title).toBe("Can't edit this bounty");
  });

  describe('#1354: closing an editor opened from somewhere else goes back there', () => {
    beforeEach(() => {
      jest.useFakeTimers();
      mockCanGoBack = true;
      mockParams = { bountyId: 'b1', openEdit: 'true' };
    });
    afterEach(() => {
      jest.useRealTimers();
      mockCanGoBack = true;
    });
    const slideAway = () => act(() => void jest.advanceTimersByTime(400));

    it('after cancelling, once the sheet is gone', () => {
      render(<BountyDashboard />);
      act(() => mockEditor.onClose());
      expect(mockBack).not.toHaveBeenCalled();
      slideAway();
      expect(mockBack).toHaveBeenCalledTimes(1);
      expect(mockToast).not.toHaveBeenCalled();
    });

    it('after saving, and says so', async () => {
      const { bountyRequestService } = require('../../lib/services/bounty-request-service');
      const { bountyService } = require('../../lib/services/bounty-service');
      jest.spyOn(bountyRequestService, 'getAll').mockResolvedValue([]);
      jest.spyOn(bountyService, 'update').mockResolvedValue({ id: 'b1' });
      render(<BountyDashboard />);
      // The form saves, then closes itself.
      await act(async () => {
        await mockEditor.onSave({ title: 'New title' });
        mockEditor.onClose();
      });
      slideAway();
      expect(mockBack).toHaveBeenCalledTimes(1);
      expect(mockToast).toHaveBeenCalledWith({ message: 'Your changes are saved.' });
    });

    it('from "Add details" too', () => {
      mockBounty = { ...mockBounty, status: 'in_progress', accepted_by: 'hunter-1' };
      render(<BountyDashboard />);
      fireEvent.press(screen.getByText('Cancel'));
      slideAway();
      expect(mockBack).toHaveBeenCalledTimes(1);
    });

    it('stays when there is nowhere to go back to, or the editor was opened here', () => {
      mockCanGoBack = false;
      const first = render(<BountyDashboard />);
      act(() => mockEditor.onClose());
      slideAway();
      first.unmount();

      mockCanGoBack = true;
      mockParams = { bountyId: 'b1' };
      render(<BountyDashboard />);
      act(() => mockEditor.onClose());
      slideAway();
      expect(mockBack).not.toHaveBeenCalled();
    });

    it('does nothing more if the poster already left', () => {
      const page = render(<BountyDashboard />);
      act(() => mockEditor.onClose());
      page.unmount();
      slideAway();
      expect(mockBack).not.toHaveBeenCalled();
    });
  });

  it('a hired bounty says what is locked, cannot be edited or cancelled, but offers "Add details"', () => {
    mockBounty = { ...mockBounty, status: 'in_progress', accepted_by: 'hunter-1' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.getByTestId('bounty-manage-locked')).toBeTruthy();
    expect(screen.queryByLabelText('Edit job details')).toBeNull();
    expect(screen.queryByLabelText('Cancel and refund')).toBeNull();
    expect(screen.queryByLabelText('Take this job down')).toBeNull();
    expect(screen.getByLabelText('Add details')).toBeTruthy();
  });

  it('a hired bounty with a cancellation pending offers nothing to add', () => {
    mockBounty = { ...mockBounty, status: 'cancellation_requested', accepted_by: 'hunter-1' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.queryByLabelText('Add details')).toBeNull();
  });

  it('a completed bounty offers no edit or cancel', () => {
    mockBounty = { ...mockBounty, status: 'completed', accepted_by: 'hunter-1' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.queryByTestId('bounty-manage-actions')).toBeNull();
    expect(screen.queryByLabelText('Edit job details')).toBeNull();
    expect(screen.queryByLabelText('Cancel and refund')).toBeNull();
  });

  it('a non-owner never sees the owner actions and is redirected off the screen', () => {
    mockRole = 'hunter';
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.queryByTestId('bounty-manage-actions')).toBeNull();
    expect(screen.queryByLabelText('Edit job details')).toBeNull();
    expect(screen.queryByLabelText('Cancel and refund')).toBeNull();
    expect(mockReplace).toHaveBeenCalled();
  });

  it('a second confirm while the cancel is in flight does not run it twice', async () => {
    let finish: (v: unknown) => void = () => {};
    mockCancel.mockImplementation(() => new Promise(r => (finish = r)));
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByLabelText('Cancel and refund');
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Cancel and refund'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    const go = lastAlert().buttons.find((b: any) => b.style === 'destructive');
    await act(async () => {
      go.onPress();
      go.onPress();
    });
    expect(mockCancel).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ refundAmount: 40, destination: 'wallet' });
    });
  });

  it('confirms in the app with the refund amount and destination, then cancels', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByLabelText('Cancel and refund');
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Cancel and refund'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    const confirm = lastAlert();
    expect(confirm.title).toBe('Cancel and refund?');
    expect(confirm.message).toContain('$40 goes back to your Bounty balance.');
    expect(mockCancel).not.toHaveBeenCalled();

    const go = confirm.buttons.find((b: any) => b.style === 'destructive');
    expect(go.text).toBe('Cancel and refund');
    await act(async () => {
      go.onPress();
    });
    await waitFor(() => expect(mockCancel).toHaveBeenCalled());
    const [bountyArg, depsArg, planArg] = mockCancel.mock.calls[0];
    expect(bountyArg.id).toBe('b1');
    expect(depsArg.refundEscrow).toBe(mockRefundEscrow);
    expect(planArg).toEqual({ refundAmount: 40, destination: 'wallet' });
    expect(mockMarkRemoved).toHaveBeenCalledWith('b1');
    expect(lastAlert().title).toBe('Bounty cancelled');
    expect(lastAlert().message).toContain('$40 is on its way back to your Bounty balance');
  });

  it('"Keep it" does nothing', async () => {
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByLabelText('Cancel and refund');
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Cancel and refund'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    const keep = lastAlert().buttons.find((b: any) => b.style === 'cancel');
    expect(keep.text).toBe('Keep my job');
    act(() => keep.onPress());
    expect(screen.queryByTestId('confirm-dialog')).toBeNull();
    expect(mockCancel).not.toHaveBeenCalled();
  });

  it('a failed refund leaves the bounty live and says nothing was lost', async () => {
    const { BountyRefundFailedError } = jest.requireActual('../../lib/services/bounty-cancel-refund');
    mockCancel.mockRejectedValue(new BountyRefundFailedError(new Error('owner_refund_in_progress')));
    render(<BountyDashboard />);
    openOtherOptions();
    await screen.findByLabelText('Cancel and refund');
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Cancel and refund'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    await act(async () => {
      lastAlert().buttons.find((b: any) => b.style === 'destructive').onPress();
    });
    await waitFor(() => expect(lastAlert().title).toBe('Refund failed'));
    expect(lastAlert().message).toContain('nothing was lost');
    expect(mockMarkRemoved).not.toHaveBeenCalled();
  });

  it('is not offered once a hunter is hired', () => {
    mockBounty = { ...mockBounty, status: 'in_progress', accepted_by: 'hunter-1' };
    render(<BountyDashboard />);
    openOtherOptions();
    expect(screen.queryByLabelText('Cancel and refund')).toBeNull();
    if (screen.queryByLabelText('More actions')) fireEvent.press(screen.getByLabelText('More actions'));
    expect(screen.queryByLabelText('Cancel and refund')).toBeNull();
  });

  it('says "Take this job down" with no refund promise for a for-honor bounty', async () => {
    mockBounty = { ...mockBounty, is_for_honor: true, amount: 0 };
    mockPlan.mockResolvedValue({ refundAmount: 0, destination: null });
    render(<BountyDashboard />);
    openOtherOptions();
    await act(async () => {
      fireEvent.press(screen.getByLabelText('Take this job down'));
    });
    await waitFor(() => expect(lastAlert().title).toBeTruthy());
    expect(lastAlert().message).toContain('no money is involved');
  });
});
