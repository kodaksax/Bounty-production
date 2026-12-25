/**
 * The public job page (app/bounty/[id]/public.tsx):
 *  - HUN-03 / HUN-15: a failed read used to render "This bounty isn't
 *    available anymore" with no retry (getById resolved null on any error,
 *    and the offline branch was unreachable on a first load). Only a read
 *    that found no row says that now; a failed one offers "Try again".
 *  - HUN-12: the offer sheet used to close on any failure and reset on reopen,
 *    so the pitch was lost. When sending again could work it stays open with
 *    the pitch and says why.
 *  - HUN-21: a double tap on Send sends one offer.
 */
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';
import * as React from 'react';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn() };
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: 'job-1' }),
  useRouter: () => mockRouter,
  useFocusEffect: () => {},
}));
jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children }: { children?: React.ReactNode }) => require('react').createElement('View', {}, children),
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children?: React.ReactNode }) => require('react').createElement('View', {}, children),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
const SIGNED_IN = { session: { user: { id: 'helper-1' } }, isEmailVerified: true, isLoading: false };
const mockAuth: { current: any } = { current: null };
jest.mock('../../components/signed-out-job', () => ({
  SignedOutJob: ({ bountyId }: { bountyId: string }) => require('react').createElement('Text', {}, `signed out: ${bountyId}`),
}));
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => mockAuth.current,
}));
jest.mock('../../hooks/useAuthProfile', () => ({ useAuthProfile: () => ({ profile: null }) }));
jest.mock('../../hooks/useNormalizedProfile', () => ({ useNormalizedProfile: () => ({ profile: null, loading: false }) }));
// The page's live channel: no real socket in a test.
const mockLive: { current: any } = { current: null };
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  useRealtimeRefresh: (options: any) => {
    mockLive.current = options;
  },
}));
jest.mock('../../hooks/useSafeBack', () => ({ useSafeBack: () => jest.fn() }));
jest.mock('../../hooks/useRequestExpiryPolicy', () => ({ useRequestExpiryPolicy: () => ({ expiryHours: 72 }) }));
jest.mock('../../hooks/useApplyLocationGate', () => ({
  useApplyLocationGate: () => ({
    run: (_args: unknown, proceed: () => void) => proceed(),
    visible: false,
    onCancel: jest.fn(),
    onSaved: jest.fn(),
  }),
}));
jest.mock('../../lib/services/auth-service', () => ({ resendVerification: jest.fn() }));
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
jest.mock('../../lib/analytics/lifecycle', () => ({ markHunterActivated: jest.fn() }));
jest.mock('../../lib/services/monitoring', () => ({ reportError: jest.fn() }));
jest.mock('../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../components/ui/skeleton-loaders', () => ({
  BountyDetailSkeleton: () => require('react').createElement('Text', { testID: 'screen-loader' }, 'loading'),
}));
jest.mock('../../components/bounty-trust-signals', () => ({ BountyTrustSignals: () => null }));
jest.mock('../../components/bounty-requirements-summary', () => ({ BountyRequirementsSummary: () => null }));
jest.mock('../../components/zip-location-modal', () => ({ ZipLocationModal: () => null }));
jest.mock('../../components/id-requirement-modal', () => ({
  IdRequirementModal: ({ visible }: { visible: boolean }) =>
    visible ? require('react').createElement('Text', { testID: 'id-requirement' }, 'ID required') : null,
}));

// eslint-disable-next-line import/first
import PublicBountyDetail from '../../app/bounty/[id]/public';
// eslint-disable-next-line import/first
import { OFFER_COPY } from '../../lib/strings/offer-copy';
// eslint-disable-next-line import/first
import { APPLY_UNCONFIRMED_COPY } from '../../lib/utils/apply-failure';

const job = {
  id: 'job-1',
  title: 'Mow the lawn',
  amount: 30,
  is_for_honor: false,
  poster_id: 'poster-1',
  user_id: 'poster-1',
  status: 'open',
  work_type: 'online',
  created_at: '2026-12-01T10:00:00Z',
  username: 'Lee',
};
const DROPPED = {
  message: 'TypeError: Network request failed',
  details: 'TypeError: Network request failed',
  hint: '',
  code: '',
};
const MISSING = /isn't available anymore/;
const OFFLINE = /We couldn't load this bounty/;

async function renderPage() {
  const utils = render(<PublicBountyDetail />);
  await act(async () => {});
  return utils;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.current = SIGNED_IN;
  mockGetAll.mockResolvedValue([]);
});

describe('loading the job', () => {
  it('reads with throwOnError', async () => {
    mockGetById.mockResolvedValue(job);
    await renderPage();
    expect(mockGetById).toHaveBeenCalledWith('job-1', { throwOnError: true });
    expect(mockGetAll).toHaveBeenCalledWith(expect.objectContaining({ userId: 'helper-1', throwOnError: true }));
  });

  it('re-reads in place when the job changes on another device', async () => {
    mockGetById.mockResolvedValue(job);
    const utils = await renderPage();
    expect(mockLive.current).toMatchObject({
      enabled: true,
      watch: [{ table: 'bounties', filter: 'id=eq.job-1' }],
    });
    mockGetById.mockResolvedValue({ ...job, title: 'Mow both lawns' });
    await act(async () => mockLive.current.onChange());
    expect(utils.getByText('Mow both lawns')).toBeTruthy();
  });

  it('a failed read offers "Try again", not "isn\'t available anymore"', async () => {
    mockGetById.mockRejectedValueOnce(DROPPED);
    const utils = await renderPage();

    expect(utils.getByText(OFFLINE)).toBeTruthy();
    expect(utils.queryByText(MISSING)).toBeNull();

    mockGetById.mockResolvedValue(job);
    await act(async () => {
      fireEvent.press(utils.getByLabelText('Try again'));
    });
    expect(utils.getByText('Mow the lawn')).toBeTruthy();
  });

  it('a failed lookup of the viewer\'s own offer is a failed read too', async () => {
    mockGetById.mockResolvedValue(job);
    mockGetAll.mockRejectedValueOnce(DROPPED);
    const utils = await renderPage();
    expect(utils.getByText(OFFLINE)).toBeTruthy();
  });

  it('only a read that found no row says the bounty is gone', async () => {
    mockGetById.mockResolvedValue(null);
    const utils = await renderPage();
    expect(utils.getByText(MISSING)).toBeTruthy();
    expect(utils.queryByLabelText('Try again')).toBeNull();
  });
});

// #1166: the page a shared link or a search opens said only "By Saturday"
// for a job with an end date, and nothing for ASAP, flexible or a picked date.
describe('when the job is', () => {
  const asap = { ...job, schedule_type: 'asap', timeline: '' };

  it('someone deciding whether to offer reads it once, in the job facts', async () => {
    mockGetById.mockResolvedValue(asap);
    const utils = await renderPage();
    expect(within(utils.getByTestId('job-facts')).getByText('Needed ASAP')).toBeTruthy();
    expect(utils.getAllByText('Needed ASAP')).toHaveLength(1);
  });

  it('someone who already offered sees it too, though the facts are gone', async () => {
    mockGetById.mockResolvedValue(asap);
    mockGetAll.mockResolvedValue([{ id: 'r1', bounty_id: 'job-1', hunter_id: 'helper-1', status: 'pending', created_at: '2026-12-02T10:00:00Z' }]);
    const utils = await renderPage();
    expect(utils.queryByTestId('job-facts')).toBeNull();
    expect(within(utils.getByTestId('job-when')).getByText('Needed ASAP')).toBeTruthy();
  });

  it('a job from before the schedule keeps its deadline', async () => {
    mockGetById.mockResolvedValue({ ...job, deadline: '2026-12-19T17:00:00Z' });
    const utils = await renderPage();
    expect(within(utils.getByTestId('job-facts')).getByText(/^By /)).toBeTruthy();
  });

  it('no time given: no empty box', async () => {
    mockGetById.mockResolvedValue(job);
    const utils = await renderPage();
    expect(utils.queryByTestId('job-when')).toBeNull();
    expect(utils.queryByText('When')).toBeNull();
  });
});

describe('signed out (#1165)', () => {
  it('shows the signed-out screen and never makes the read that would be refused', async () => {
    mockAuth.current = { session: null, isEmailVerified: false, isLoading: false };
    const utils = await renderPage();
    expect(utils.getByText('signed out: job-1')).toBeTruthy();
    expect(mockGetById).not.toHaveBeenCalled();
  });

  it('waits for the session before deciding, then loads for whoever it is', async () => {
    mockAuth.current = { session: null, isEmailVerified: false, isLoading: true };
    mockGetById.mockResolvedValue(job);
    const utils = await renderPage();
    expect(utils.queryByText(/signed out/)).toBeNull();
    expect(mockGetById).not.toHaveBeenCalled();
    mockAuth.current = SIGNED_IN;
    await act(async () => utils.rerender(<PublicBountyDetail />));
    expect(mockGetById).toHaveBeenCalledTimes(1);
    expect(utils.getByLabelText('Offer to do this')).toBeTruthy();
  });
});

describe('sending an offer', () => {
  async function openSheet() {
    mockGetById.mockResolvedValue(job);
    const utils = await renderPage();
    await act(async () => {
      fireEvent.press(utils.getByLabelText('Offer to do this'));
    });
    return utils;
  }

  it('keeps the sheet open with the pitch when the connection drops', async () => {
    mockCreate.mockResolvedValue({ success: false, error: 'TypeError: Network request failed' });
    const utils = await openSheet();
    fireEvent.changeText(utils.getByLabelText(OFFER_COPY.pitchLabel), 'I mow every weekend');
    await act(async () => {
      fireEvent.press(utils.getByTestId('offer-send'));
    });

    expect(utils.getByTestId('offer-send-error').props.children).toBe(APPLY_UNCONFIRMED_COPY.message);
    expect(utils.getByLabelText(OFFER_COPY.pitchLabel).props.value).toBe('I mow every weekend');
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ message: 'I mow every weekend' }));
  });

  // #1168: the offer can be saved and only the answer lost. Asking for another
  // send then is wrong, so the page looks before it says anything.
  it('finds an offer that was saved although the connection dropped', async () => {
    mockCreate.mockResolvedValue({ success: false, error: 'TypeError: Network request failed' });
    const utils = await openSheet();
    fireEvent.changeText(utils.getByLabelText(OFFER_COPY.pitchLabel), 'I mow every weekend');
    mockGetAll.mockResolvedValue([{ id: 'r1', status: 'pending' }]);
    await act(async () => {
      fireEvent.press(utils.getByTestId('offer-send'));
    });
    expect(mockGetAll).toHaveBeenLastCalledWith(expect.objectContaining({ userId: 'helper-1', throwOnError: true }));
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/in-progress/job-1/hunter?sent=offer'));
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it('keeps the pitch and the error when the check cannot run either', async () => {
    mockCreate.mockResolvedValue({ success: false, error: 'TypeError: Network request failed' });
    const utils = await openSheet();
    fireEvent.changeText(utils.getByLabelText(OFFER_COPY.pitchLabel), 'I mow every weekend');
    mockGetAll.mockRejectedValue(new Error('Network request failed'));
    await act(async () => {
      fireEvent.press(utils.getByTestId('offer-send'));
    });
    expect(utils.getByTestId('offer-send-error').props.children).toBe(APPLY_UNCONFIRMED_COPY.message);
    expect(utils.getByLabelText(OFFER_COPY.pitchLabel).props.value).toBe('I mow every weekend');
  });

  it('an ID requirement closes the sheet and opens the ID requirement', async () => {
    mockCreate.mockResolvedValue({ success: false, error: 'This poster requires ID verification to apply' });
    const utils = await openSheet();
    await act(async () => {
      fireEvent.press(utils.getByTestId('offer-send'));
    });
    expect(utils.getByTestId('id-requirement')).toBeTruthy();
  });

  // #1168: the job page said "Application sent" in an alert (Track it /
  // Keep browsing) while the feed's sheet opened the offer, which says
  // "Offer sent to …". Both now do the latter, once the sheet has closed.
  it('a sent offer closes the sheet and opens the offer, with no alert in the way', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const alert = jest.spyOn(require('react-native').Alert, 'alert').mockImplementation(() => {});
    mockCreate.mockResolvedValue({ success: true, request: { id: 'r1', status: 'pending' } });
    const utils = await openSheet();
    fireEvent.changeText(utils.getByLabelText(OFFER_COPY.pitchLabel), 'I mow every weekend');
    await act(async () => {
      fireEvent.press(utils.getByTestId('offer-send'));
    });
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith('/in-progress/job-1/hunter?sent=offer'));
    expect(alert.mock.calls.map((c) => c[0])).not.toContain('Application sent');
    expect(utils.queryByTestId('offer-send')).toBeNull();
    alert.mockRestore();
  });

  it('a double tap on Send sends one offer', async () => {
    let finish!: (v: unknown) => void;
    mockCreate.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const utils = await openSheet();
    const send = utils.getByTestId('offer-send');
    await act(async () => {
      fireEvent.press(send);
      fireEvent.press(send);
    });
    expect(mockCreate).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ success: false, error: 'TypeError: Network request failed' });
    });
  });
});
