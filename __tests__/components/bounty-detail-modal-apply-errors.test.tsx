/**
 * HUN-02: the feed's job detail used to answer EVERY failed offer with
 * "Connection problem — your offer may have gone through. Tap Check", and its
 * Check read a failed lookup as "it didn't go through", so a refused offer
 * looped Check → Retry → Check. Refusals now get their reason (and an ID
 * requirement opens the ID sheet); only a dropped connection asks to check,
 * and the check reads with throwOnError.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import * as React from 'react';
import { Alert } from 'react-native';

// Live updates have their own tests; unmocked, this opens a real socket.
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  ...jest.requireActual('../../hooks/useRealtimeRefresh'),
  useRealtimeRefresh: jest.fn(),
}));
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
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ isEmailVerified: true, session: { user: { id: 'helper-1' } } }),
}));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
// The ZIP step passes straight through to the confirm.
jest.mock('../../hooks/useApplyLocationGate', () => ({
  useApplyLocationGate: () => ({
    run: (_args: unknown, proceed: () => void) => proceed(),
    visible: false,
    onCancel: jest.fn(),
    onSaved: jest.fn(),
  }),
}));
const mockGetById = jest.fn();
const mockGetAll = jest.fn();
const mockCreate = jest.fn();
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getById: (...a: unknown[]) => mockGetById(...a) },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: {
    getAll: (...a: unknown[]) => mockGetAll(...a),
    create: (...a: unknown[]) => mockCreate(...a),
  },
}));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/services/storage-service', () => ({ storageService: {} }));
jest.mock('../../hooks/useBountyTrustSignals', () => ({
  useBountyTrustSignals: () => ({ fundingState: null, posterLine: '', idVerified: false }),
}));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));
jest.mock('../../components/zip-location-modal', () => ({ ZipLocationModal: () => null }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('../../components/id-requirement-modal', () => ({
  IdRequirementModal: ({ visible }: { visible: boolean }) =>
    visible ? require('react').createElement('Text', { testID: 'id-requirement' }, 'ID required') : null,
}));

// eslint-disable-next-line import/first
import { BountyDetailModal } from '../../components/bountydetailmodal';
// eslint-disable-next-line import/first
import { OFFER_COPY } from '../../lib/strings/offer-copy';
// eslint-disable-next-line import/first
import { APPLICATION_CLOSED_CODE, APPLY_REFUSED_COPY } from '../../lib/utils/apply-failure';
// eslint-disable-next-line import/first
import { analyticsService } from '../../lib/services/analytics-service';

const alert = Alert.alert as jest.Mock;

const job = {
  id: 'job-1',
  title: 'Mow the lawn',
  price: 30,
  distance: 2,
  user_id: 'poster-1',
  username: 'Lee',
  status: 'open',
  schedule_type: 'flexible',
  skills_required: 'none',
  location: 'Elm St',
  attachments: [],
  payment_architecture_version: 1,
} as never;

/** Opens the offer step, where the note and "Send offer" are. */
async function openStep(utils: ReturnType<typeof render>) {
  await act(async () => {
    fireEvent.press(utils.getByText('Offer to do this job'));
  });
}

/** Opens the offer step if needed, sends, confirms, and lets it settle. */
async function sendOffer(utils: ReturnType<typeof render>) {
  if (!utils.queryByTestId('offer-step')) await openStep(utils);
  await act(async () => {
    fireEvent.press(utils.getByTestId('offer-step-send'));
  });
  const confirm = alert.mock.calls.find(([title]) => title === OFFER_COPY.confirmTitle);
  if (!confirm) throw new Error('no confirm alert');
  const send = (confirm[2] as { text: string; onPress?: () => void }[]).find((b) => b.text === OFFER_COPY.confirmSend);
  await act(async () => {
    send?.onPress?.();
  });
  await act(async () => {});
}

const titles = () => alert.mock.calls.map(([title]) => title);

beforeEach(() => {
  jest.clearAllMocks();
  mockGetAll.mockResolvedValue([]);
  mockGetById.mockResolvedValue(null);
});

it('checks for an earlier offer with throwOnError', async () => {
  render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
  await act(async () => {});
  expect(mockGetAll).toHaveBeenCalledWith({ bountyId: 'job-1', userId: 'helper-1', throwOnError: true });
});

it('a closed bounty gets its reason and a reload, never "may have gone through"', async () => {
  mockCreate.mockResolvedValue({ success: false, error: 'This bounty is no longer accepting applications.' });
  const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
  await sendOffer(utils);

  expect(titles()).not.toContain(OFFER_COPY.networkTitle);
  expect(titles()).toContain('Bounty No Longer Available');
  expect(mockGetById).toHaveBeenCalledWith('job-1', { throwOnError: true });
});

it('an offer already turned down is not "sent" and not "may have gone through"', async () => {
  mockCreate.mockResolvedValue({
    success: false,
    error: "You already sent an offer for this job and it wasn't chosen, so you can't send another.",
    code: APPLICATION_CLOSED_CODE,
  });
  const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
  await sendOffer(utils);

  expect(titles()).not.toContain(OFFER_COPY.networkTitle);
  expect(mockPush).not.toHaveBeenCalled();
  expect(titles()).toContain('Offer already sent');
});

it('a sent offer closes the sheet and opens the offer, with no alert in the way', async () => {
  mockCreate.mockResolvedValue({ success: true, request: { id: 'r1', status: 'pending' } });
  const onClose = jest.fn();
  const utils = render(<BountyDetailModal bounty={job} onClose={onClose} />);
  await sendOffer(utils);

  expect(onClose).toHaveBeenCalled();
  expect(mockPush).toHaveBeenCalledWith('/in-progress/job-1/hunter?sent=offer');
  expect(titles()).toEqual([OFFER_COPY.confirmTitle]);
});

it('a row-level security refusal gets offer copy and its code on application_failed', async () => {
  mockCreate.mockResolvedValue({
    success: false,
    error: 'new row violates row-level security policy for table "bounty_requests"',
    code: '42501',
  });
  const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
  await sendOffer(utils);

  expect(titles()).toContain(APPLY_REFUSED_COPY.title);
  expect(titles()).not.toContain('Access Denied');
  expect(analyticsService.trackEvent).toHaveBeenCalledWith(
    'application_failed',
    expect.objectContaining({ reason: 'validation', error_code: '42501' })
  );
});

it('an ID requirement opens the ID sheet', async () => {
  mockCreate.mockResolvedValue({ success: false, error: 'This poster requires ID verification to apply' });
  const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
  await sendOffer(utils);

  expect(utils.getByTestId('id-requirement')).toBeTruthy();
  expect(titles()).not.toContain(OFFER_COPY.networkTitle);
});

it('only a dropped connection asks to check, and a check that fails says so', async () => {
  mockCreate.mockResolvedValue({ success: false, error: 'TypeError: Network request failed' });
  const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
  await sendOffer(utils);

  const network = alert.mock.calls.find(([title]) => title === OFFER_COPY.networkTitle);
  expect(network).toBeTruthy();
  const check = (network![2] as { text: string; onPress?: () => void }[]).find((b) => b.text === OFFER_COPY.check);

  mockGetAll.mockClear();
  mockGetAll.mockRejectedValue(new Error('Network request failed'));
  await act(async () => {
    check?.onPress?.();
  });
  await act(async () => {});

  expect(mockGetAll).toHaveBeenCalledWith({ bountyId: 'job-1', userId: 'helper-1', throwOnError: true });
  expect(titles()).toContain(OFFER_COPY.checkFailTitle);
  expect(titles()).not.toContain(OFFER_COPY.notFoundTitle);
});

it('a check that finds only a turned-down offer does not say "sent"', async () => {
  mockCreate.mockResolvedValue({ success: false, error: 'TypeError: Network request failed' });
  const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
  await sendOffer(utils);
  const network = alert.mock.calls.find(([title]) => title === OFFER_COPY.networkTitle);
  const check = (network![2] as { text: string; onPress?: () => void }[]).find((b) => b.text === OFFER_COPY.check);

  mockGetAll.mockResolvedValue([{ id: 'r0', status: 'rejected' }]);
  await act(async () => {
    check?.onPress?.();
  });
  await act(async () => {});

  expect(titles()).not.toContain(OFFER_COPY.foundTitle);
  expect(titles()).toContain(OFFER_COPY.notFoundTitle);
});

describe('offer message rules on the job detail (#1078)', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { APPLICATION_MESSAGE_INVALID_CODE } = require('../../lib/utils/application-message-rules');
  const textOf = (n: any): string =>
    typeof n === 'string' ? n : Array.isArray(n) ? n.map(textOf).join(' ') : n && n.children ? textOf(n.children) : '';

  it('no longer stops at 300 characters: 1,000 is the limit, with a counter', async () => {
    const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
    await openStep(utils);
    const input = utils.getByTestId('offer-message-input');
    expect(input.props.maxLength).toBeUndefined();
    fireEvent.changeText(input, 'a'.repeat(650));
    expect(textOf(utils.getByTestId('offer-message-counter'))).toBe('650 / 1,000');
  });

  it('a phone number is named under the box and the offer is not sent', async () => {
    const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
    await openStep(utils);
    fireEvent.changeText(utils.getByTestId('offer-message-input'), 'Text me at 443-547-5892');
    expect(textOf(utils.getByTestId('offer-message-error'))).toMatch(/^Remove the phone number/);
    await act(async () => {
      fireEvent.press(utils.getByTestId('offer-step-send'));
    });
    expect(titles()).not.toContain(OFFER_COPY.confirmTitle);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(utils.getByTestId('offer-message-input').props.value).toBe('Text me at 443-547-5892');
  });

  it("the server's message refusal shows under the box (no alert) and keeps the text", async () => {
    mockCreate.mockResolvedValue({
      success: false,
      error: 'Remove the website link from your message. You can share contact details once the poster chooses you.',
      code: APPLICATION_MESSAGE_INVALID_CODE,
    });
    const utils = render(<BountyDetailModal bounty={job} onClose={jest.fn()} />);
    await openStep(utils);
    fireEvent.changeText(utils.getByTestId('offer-message-input'), 'I am nearby and free today');
    await sendOffer(utils);
    expect(textOf(utils.getByTestId('offer-message-error'))).toMatch(/^Remove the website link/);
    expect(titles()).not.toContain(OFFER_COPY.networkTitle);
    expect(utils.getByTestId('offer-message-input').props.value).toBe('I am nearby and free today');
  });
});
