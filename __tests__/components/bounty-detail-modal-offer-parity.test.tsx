/**
 * #1168 (A-02): the feed's job sheet and the job page must follow the same
 * offer rules. The feed let a helper send a blank offer on a $150+ job (only
 * the job page's ApplicationPitchModal asked for a "why you?" note), and an
 * unverified helper got an OK-only alert with no way to get another link.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import * as React from 'react';
import { Alert } from 'react-native';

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
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn(), back: jest.fn() }) }));
jest.mock('../../hooks/useNormalizedProfile', () => ({
  useNormalizedProfile: () => ({ profile: { username: 'Lee' }, loading: false }),
}));
const mockAuth = { isEmailVerified: true, session: { user: { id: 'helper-1', email: 'helper@example.com' } } };
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => mockAuth }));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
jest.mock('../../hooks/useApplyLocationGate', () => ({
  useApplyLocationGate: () => ({
    run: (_args: unknown, proceed: () => void) => proceed(),
    visible: false,
    onCancel: jest.fn(),
    onSaved: jest.fn(),
  }),
}));
const mockCreate = jest.fn();
jest.mock('../../lib/services/bounty-service', () => ({ bountyService: { getById: jest.fn().mockResolvedValue(null) } }));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: {
    getAll: jest.fn().mockResolvedValue([]),
    create: (...a: unknown[]) => mockCreate(...a),
  },
}));
const mockResend = jest.fn();
jest.mock('../../lib/services/auth-service', () => ({ resendVerification: (...a: unknown[]) => mockResend(...a) }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/services/storage-service', () => ({ storageService: {} }));
jest.mock('../../components/bounty-trust-signals', () => ({ BountyTrustSignals: () => null }));
jest.mock('../../components/ReportModal', () => ({ ReportModal: () => null }));
jest.mock('../../components/zip-location-modal', () => ({ ZipLocationModal: () => null }));
jest.mock('../../components/attachment-viewer-modal', () => ({ AttachmentViewerModal: () => null }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('../../components/id-requirement-modal', () => ({ IdRequirementModal: () => null }));

// eslint-disable-next-line import/first
import { BountyDetailModal } from '../../components/bountydetailmodal';
// eslint-disable-next-line import/first
import { OFFER_COPY } from '../../lib/strings/offer-copy';
// eslint-disable-next-line import/first
import { analyticsService } from '../../lib/services/analytics-service';
// eslint-disable-next-line import/first
import { getPitchPrompt } from '../../lib/utils/pitch-requirement';

const alert = Alert.alert as jest.Mock;
const titles = () => alert.mock.calls.map(([title]) => title);

const base = {
  id: 'job-1',
  title: 'Paint the fence',
  distance: 2,
  user_id: 'poster-1',
  username: 'Lee',
  status: 'open',
  schedule_type: 'flexible',
  skills_required: 'none',
  location: 'Elm St',
  attachments: [],
  payment_architecture_version: 1,
  category: 'labor',
};
const bigJob = { ...base, price: 200 } as never;
const smallJob = { ...base, price: 30 } as never;
const NOTE = 'I painted two fences last summer';

async function tapOffer(utils: ReturnType<typeof render>) {
  await act(async () => {
    fireEvent.press(utils.getByText('Offer to do this job'));
  });
}

/** "Send offer" in the offer step. A nearby job sends with no second dialog. */
async function tapSend(utils: ReturnType<typeof render>) {
  await act(async () => {
    fireEvent.press(utils.getByTestId('offer-step-send'));
  });
  await act(async () => {});
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.isEmailVerified = true;
  mockCreate.mockResolvedValue({ success: true, data: { id: 'req-1' } });
});

describe('a $150+ job from the feed', () => {
  it('asks for a note before anything is typed, not "(optional)"', async () => {
    const utils = render(<BountyDetailModal bounty={bigJob} onClose={jest.fn()} />);
    await act(async () => {});
    await tapOffer(utils);
    expect(utils.queryByText(/optional/i)).toBeNull();
    expect(utils.getByTestId('offer-message-input').props.placeholder).toBe(getPitchPrompt('labor'));
    expect(utils.getByTestId('offer-message-input').props.accessibilityLabel).toContain(OFFER_COPY.noteRequired);
    expect(utils.getByTestId('offer-message-error')).toHaveTextContent(OFFER_COPY.pitchRequiredRule(20));
    expect(utils.getByTestId('offer-message-counter')).toHaveTextContent('0/20');
  });

  it('blocks a blank offer with the reason under the box, and sends nothing', async () => {
    const utils = render(<BountyDetailModal bounty={bigJob} onClose={jest.fn()} />);
    await act(async () => {});
    await tapOffer(utils);
    await tapSend(utils);

    expect(mockCreate).not.toHaveBeenCalled();
    expect(utils.getByTestId('offer-message-error')).toHaveTextContent(OFFER_COPY.pitchTooShort(20));
    expect(analyticsService.trackEvent).toHaveBeenCalledWith(
      'pitch_blocked',
      expect.objectContaining({ bounty_id: 'job-1', pitch_length: 0, source: 'modal' })
    );
  });

  it('blocks a note under 20 characters, then sends once it is long enough', async () => {
    const utils = render(<BountyDetailModal bounty={bigJob} onClose={jest.fn()} />);
    await act(async () => {});
    await tapOffer(utils);
    fireEvent.changeText(utils.getByTestId('offer-message-input'), 'I can do it');
    await tapSend(utils);
    expect(mockCreate).not.toHaveBeenCalled();

    fireEvent.changeText(utils.getByTestId('offer-message-input'), NOTE);
    expect(utils.getByTestId('offer-message-error')).not.toHaveTextContent(OFFER_COPY.pitchTooShort(20));
    await tapSend(utils);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ bounty_id: 'job-1', message: NOTE }));
  });
});

it('a job under $150 still sends without a note', async () => {
  const utils = render(<BountyDetailModal bounty={smallJob} onClose={jest.fn()} />);
  await act(async () => {});
  await tapOffer(utils);
  expect(utils.getByTestId('offer-message-input').props.placeholder).toBe(OFFER_COPY.notePlaceholder);
  await tapSend(utils);
  expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ message: null }));
});

describe('an unverified email', () => {
  beforeEach(() => {
    mockAuth.isEmailVerified = false;
  });

  it('offers "Resend email", which sends a new link to their address', async () => {
    mockResend.mockResolvedValue({ success: true });
    const utils = render(<BountyDetailModal bounty={smallJob} onClose={jest.fn()} />);
    await act(async () => {});
    await tapOffer(utils);

    const gate = alert.mock.calls.find(([title]) => title === OFFER_COPY.verifyEmailTitle);
    const buttons = (gate?.[2] ?? []) as { text: string; onPress?: () => Promise<void> }[];
    expect(buttons.map((b) => b.text)).toEqual([OFFER_COPY.notNow, OFFER_COPY.resendEmail]);
    await act(async () => {
      await buttons[1].onPress?.();
    });
    expect(mockResend).toHaveBeenCalledWith('helper@example.com');
    expect(titles()).toContain(OFFER_COPY.resendSentTitle);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('says why when the link could not be sent', async () => {
    mockResend.mockResolvedValue({ success: false, message: 'Too many requests' });
    const utils = render(<BountyDetailModal bounty={smallJob} onClose={jest.fn()} />);
    await act(async () => {});
    await tapOffer(utils);
    const gate = alert.mock.calls.find(([title]) => title === OFFER_COPY.verifyEmailTitle);
    const resend = ((gate?.[2] ?? []) as { text: string; onPress?: () => Promise<void> }[])[1];
    await act(async () => {
      await resend.onPress?.();
    });
    expect(alert).toHaveBeenLastCalledWith(OFFER_COPY.resendFailTitle, 'Too many requests');
  });
});
