/**
 * The redesigned job detail: a sheet that shows the job first, with the note
 * and "Send offer" in a second step. What it shows for each funding state,
 * who sees the street address, and how the step opens, closes and refuses.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import * as React from 'react';
import { Alert } from 'react-native';

jest.mock('../../hooks/useRealtimeRefresh', () => ({ useRealtimeRefresh: jest.fn() }));
jest.mock('@expo/vector-icons/MaterialIcons', () => () => null);
jest.mock('../../components/ui/avatar', () => ({
  Avatar: ({ children }: { children?: React.ReactNode }) => children ?? null,
  AvatarImage: () => null,
  AvatarFallback: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));
const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush, back: jest.fn() }) }));
jest.mock('../../hooks/useNormalizedProfile', () => ({
  useNormalizedProfile: () => ({ profile: { username: 'Lee' }, loading: false }),
}));
const mockAuth = { isEmailVerified: true, session: { user: { id: 'helper-1' } } };
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => mockAuth }));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: (_id: string, allowed: boolean) => ({ exact: allowed ? { street: '12 Elm St' } : null }),
  formatExactAddress: (exact: { street: string } | null) => exact?.street ?? null,
}));
const mockGateRun = jest.fn();
jest.mock('../../hooks/useApplyLocationGate', () => ({
  useApplyLocationGate: () => ({ run: mockGateRun, visible: false, onCancel: jest.fn(), onSaved: jest.fn() }),
}));
const mockTrust = { fundingState: null as string | null, posterLine: '', idVerified: false };
jest.mock('../../hooks/useBountyTrustSignals', () => ({ useBountyTrustSignals: () => mockTrust }));
const mockGetAll = jest.fn();
const mockCreate = jest.fn();
jest.mock('../../lib/services/bounty-service', () => ({ bountyService: { getById: jest.fn(async () => null) } }));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: (...a: unknown[]) => mockGetAll(...a), create: (...a: unknown[]) => mockCreate(...a) },
}));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/services/storage-service', () => ({ storageService: {} }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));
jest.mock('../../components/zip-location-modal', () => ({ ZipLocationModal: () => null }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));

// eslint-disable-next-line import/first
import { BountyDetailModal } from '../../components/bountydetailmodal';
// eslint-disable-next-line import/first
import { OFFER_COPY } from '../../lib/strings/offer-copy';
// eslint-disable-next-line import/first
import { trustSafetyStrings } from '../../lib/strings/trust-safety';
// eslint-disable-next-line import/first
import { analyticsService } from '../../lib/services/analytics-service';

const alert = Alert.alert as jest.Mock;
const track = analyticsService.trackEvent as jest.Mock;

const job = (over: Record<string, unknown> = {}) =>
  ({
    id: 'job-1',
    title: 'Mow the lawn',
    price: 30,
    distance: 2,
    user_id: 'poster-1',
    username: 'Lee',
    status: 'open',
    schedule_type: 'flexible',
    skills_required: 'Mower',
    location: 'Baltimore, MD',
    attachments: [],
    payment_architecture_version: 1,
    ...over,
  }) as never;

const show = async (over: Record<string, unknown> = {}, onClose = jest.fn()) => {
  const r = render(<BountyDetailModal bounty={job(over)} onClose={onClose} />);
  await act(async () => {});
  return r;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockGetAll.mockResolvedValue([]);
  mockCreate.mockResolvedValue({ success: true, request: { id: 'r1', status: 'pending' } });
  mockGateRun.mockImplementation(async (_job: unknown, proceed: () => void) => proceed());
  mockAuth.isEmailVerified = true;
  Object.assign(mockTrust, { fundingState: null, posterLine: '', idVerified: false });
});

describe('the job', () => {
  it('opens on the job, with no message box and the one-line safety notice', async () => {
    const r = await show();
    expect(r.queryByTestId('offer-message-input')).toBeNull();
    expect(r.getByTestId('detail-offer-notes').props.children).toBe(OFFER_COPY.dontStartYet);
  });

  it.each([
    ['held', 'Payment held by Bounty'],
    ['held_on_selection', 'Payment held once you’re chosen'],
    ['not_held', 'No payment held'],
  ])('funding %s reads "%s", and a tap explains it', async (state, text) => {
    mockTrust.fundingState = state;
    const r = await show();
    expect(r.getByText(text)).toBeTruthy();
    const row = r.getByTestId('bounty-funding-state');
    // Read out in full without opening it.
    expect(row.props.accessibilityLabel).toMatch(/Bounty/);
    expect(r.queryByText(/^Bounty (is|takes|isn)/)).toBeNull();
    fireEvent.press(row);
    expect(r.getByText(/^Bounty (is|takes|isn)/)).toBeTruthy();
  });

  it.each([null, 'not_applicable'])('says nothing about funding when it is %s', async (state) => {
    mockTrust.fundingState = state;
    const r = await show();
    expect(r.queryByTestId('bounty-funding-state')).toBeNull();
  });

  it('shows ID verified only when it is', async () => {
    expect((await show()).queryByText('ID verified')).toBeNull();
    mockTrust.idVerified = true;
    expect((await show()).getByText('ID verified')).toBeTruthy();
  });

  it('honor jobs show no take-home and no fee', async () => {
    const r = await show({ is_for_honor: true, price: 0 });
    expect(r.getByText('♥ For Honor')).toBeTruthy();
    expect(r.queryByText(/% fee/)).toBeNull();
  });

  it('gives the street address only to the chosen helper', async () => {
    const before = await show();
    expect(before.getByText('Baltimore, MD')).toBeTruthy();
    expect(before.getByText('The street address is private until you’re chosen.')).toBeTruthy();
    const after = await show({ accepted_by: 'helper-1' });
    expect(after.getByText('12 Elm St')).toBeTruthy();
    expect(after.queryByText(/private until/)).toBeNull();
  });

  it('online jobs have no location row; an unknown distance is Location TBD', async () => {
    const online = await show({ work_type: 'online' });
    expect(online.getByText('Online')).toBeTruthy();
    expect(online.queryByText('Location')).toBeNull();
    expect((await show({ distance: null })).getByText('Location TBD')).toBeTruthy();
  });

  it('files are rows; photos are not', async () => {
    const r = await show({
      attachments: [
        { id: 'a', name: 'yard.jpg', uri: 'https://x/yard.jpg', mimeType: 'image/jpeg' },
        { id: 'b', name: 'rules.pdf', uri: 'https://x/rules.pdf', mimeType: 'application/pdf' },
      ],
    });
    expect(r.getByText('rules.pdf')).toBeTruthy();
    expect(r.queryByText('yard.jpg')).toBeNull();
  });

  it('the poster goes to their own job instead of offering', async () => {
    const onClose = jest.fn();
    const r = await show({ user_id: 'helper-1' }, onClose);
    await act(async () => {
      fireEvent.press(r.getByText(OFFER_COPY.goToYourJob));
    });
    expect(onClose).toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith('/postings/job-1');
    expect(track).not.toHaveBeenCalledWith('application_started', expect.anything());
  });

  it('the poster can edit their own job from the sheet; the job page opens its editor', async () => {
    const onClose = jest.fn();
    const r = await show({ user_id: 'helper-1' }, onClose);
    await act(async () => {
      fireEvent.press(r.getByTestId('detail-edit-own'));
    });
    expect(onClose).toHaveBeenCalled();
    expect(mockPush).toHaveBeenCalledWith('/postings/job-1?openEdit=true');
    expect(track).toHaveBeenCalledWith('bounty_edit_entry_tapped', { bounty_id: 'job-1', source: 'detail_sheet' });
  });

  it('a helper looking at someone else\'s job sees no Edit', async () => {
    const r = await show();
    expect(r.queryByTestId('detail-edit-own')).toBeNull();
  });
});

describe('the offer step', () => {
  const press = (r: Awaited<ReturnType<typeof show>>) =>
    act(async () => {
      fireEvent.press(r.getByText(OFFER_COPY.offer));
    });

  it('opens with the take-home, and reports the start once', async () => {
    const r = await show();
    await press(r);
    expect(r.getByText('You get $27.60 · Mow the lawn')).toBeTruthy();
    expect(r.getByText(/^Note to Lee/)).toBeTruthy();
    expect(track.mock.calls.filter(([name]) => name === 'application_started')).toHaveLength(1);
  });

  it('keeps the note when closed and opened again', async () => {
    const r = await show();
    await press(r);
    fireEvent.changeText(r.getByTestId('offer-message-input'), 'Free on Sunday');
    await act(async () => {
      fireEvent.press(r.getAllByLabelText(OFFER_COPY.closeStep)[1]);
    });
    await press(r);
    expect(r.getByTestId('offer-message-input').props.value).toBe('Free on Sunday');
  });

  it('warns about payment outside Bounty without blocking the note', async () => {
    const r = await show();
    await press(r);
    fireEvent.changeText(r.getByTestId('offer-message-input'), 'Can you pay me on Venmo instead?');
    expect(r.getByTestId('offer-message-error').props.children).toBe(trustSafetyStrings.profile);
  });

  it('refuses before a note is written when the offer could never be sent', async () => {
    mockAuth.isEmailVerified = false;
    const r = await show();
    await press(r);
    expect(alert.mock.calls[0][0]).toBe(OFFER_COPY.verifyEmailTitle);
    expect(r.queryByTestId('offer-step')).toBeNull();

    alert.mockClear();
    mockAuth.isEmailVerified = true;
    const taken = await show({ status: 'in_progress' });
    await press(taken);
    expect(alert.mock.calls[0][0]).toBe(OFFER_COPY.takenTitle);
    expect(taken.queryByTestId('offer-step')).toBeNull();
  });
});

describe('sending', () => {
  const send = async (over: Record<string, unknown>) => {
    const r = await show(over);
    await act(async () => {
      fireEvent.press(r.getByText(OFFER_COPY.offer));
    });
    await act(async () => {
      fireEvent.press(r.getByTestId('offer-step-send'));
    });
    await act(async () => {});
    return r;
  };

  it.each([
    ['nearby', { distance: 2 }],
    ['exactly 50 miles away', { distance: 50 }],
    ['online, however far', { distance: 2000, work_type: 'online' }],
    ['at an unknown distance', { distance: null }],
  ])('a job %s sends on "Send offer", with no dialog', async (_name, over) => {
    await send(over);
    expect(alert).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('shows the safety line beside "Send offer"', async () => {
    const r = await show();
    await act(async () => {
      fireEvent.press(r.getByText(OFFER_COPY.offer));
    });
    expect(r.getByTestId('offer-step-safety').props.children).toBe(OFFER_COPY.dontStartYet);
  });

  it('a far-away job asks first, with the full safety notice, and sends on yes', async () => {
    await send({ distance: 807.6 });
    expect(mockCreate).not.toHaveBeenCalled();
    const [title, body, buttons] = alert.mock.calls[0];
    expect(title).toBe(OFFER_COPY.farConfirmTitle);
    expect(body).toContain('about 808 miles');
    expect(body).toContain(trustSafetyStrings.beforeAcceptance);
    await act(async () => {
      buttons.find((b: { text: string }) => b.text === OFFER_COPY.confirmSend).onPress();
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('waits for the ZIP prompt, then sends once', async () => {
    let zipSaved = () => {};
    mockGateRun.mockImplementation(async (_job: unknown, proceed: () => void) => {
      zipSaved = proceed;
    });
    const r = await send({ distance: 2 });
    expect(mockCreate).not.toHaveBeenCalled();
    // Cancelling the prompt leaves the button usable.
    expect(r.getByTestId('offer-step-send').props.accessibilityState.disabled).toBe(false);
    await act(async () => zipSaved());
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('a double tap while the location is being looked up sends once', async () => {
    let lookedUp = () => {};
    mockGateRun.mockImplementation(
      (_job: unknown, proceed: () => void) =>
        new Promise<void>((resolve) => {
          lookedUp = () => {
            proceed();
            resolve();
          };
        })
    );
    const r = await send({ distance: 2 });
    await act(async () => {
      fireEvent.press(r.getByTestId('offer-step-send'));
    });
    await act(async () => lookedUp());
    await act(async () => {});
    expect(mockGateRun).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});

describe('after the offer', () => {
  it('pending: says so, keeps the safety message, and cannot be sent again', async () => {
    mockGetAll.mockResolvedValue([{ id: 'r1', status: 'pending' }]);
    const r = await show();
    expect(r.getByText(trustSafetyStrings.pendingApplication)).toBeTruthy();
    fireEvent.press(r.getAllByText(OFFER_COPY.offerSent)[1]);
    expect(r.queryByTestId('offer-step')).toBeNull();
  });

  it('chosen: says so and keeps the job on Bounty', async () => {
    mockGetAll.mockResolvedValue([{ id: 'r1', status: 'accepted' }]);
    const r = await show({ accepted_by: 'helper-1', status: 'in_progress' });
    expect(r.getByText(OFFER_COPY.chosen)).toBeTruthy();
    expect(r.getByText(trustSafetyStrings.acceptedWork)).toBeTruthy();
    expect(r.queryByText(OFFER_COPY.offerSent)).toBeNull();
    await act(async () => {
      fireEvent.press(r.getByText(OFFER_COPY.goToYourJob));
    });
    expect(mockPush).toHaveBeenCalledWith('/in-progress/job-1/hunter');
  });
});
