/**
 * A bounty edited while someone is looking at it: the detail sheet a card
 * opens, and the cards whose memo decides what counts as a change.
 */
import { act, fireEvent, render } from '@testing-library/react-native';
import * as React from 'react';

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
jest.mock('../../hooks/use-auth-context', () => ({
  useAuthContext: () => ({ isEmailVerified: true, session: { user: { id: 'helper-1' } } }),
}));
jest.mock('../../hooks/useBountyExactLocation', () => ({
  useBountyExactLocation: () => ({ exact: null }),
  formatExactAddress: () => null,
}));
jest.mock('../../hooks/useApplyLocationGate', () => ({
  useApplyLocationGate: () => ({ run: jest.fn(), visible: false, onCancel: jest.fn(), onSaved: jest.fn() }),
}));
const mockLive: { current: any } = { current: null };
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  useRealtimeRefresh: (args: any) => {
    mockLive.current = args;
  },
}));
const mockGetById = jest.fn();
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getById: (...a: unknown[]) => mockGetById(...a) },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn(async () => []), create: jest.fn() },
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
jest.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
jest.mock('expo-image', () => ({
  Image: (props: any) => require('react').createElement('ExpoImage', { testID: 'cover', ...props }),
}));

// eslint-disable-next-line import/first
import { BountyDetailModal } from '../../components/bountydetailmodal';
// eslint-disable-next-line import/first
import { BountyFeaturedItem } from '../../components/bounty-featured-item';
// eslint-disable-next-line import/first
import { BountyGridItem } from '../../components/bounty-grid-item';

const card = { id: 'job-1', title: 'Mow the lawn', price: 30, distance: 2, user_id: 'p1', username: 'Lee' };
const stored = (over: object = {}) => ({
  id: 'job-1',
  title: 'Mow the lawn',
  description: 'Front yard only',
  amount: 30,
  status: 'open',
  user_id: 'p1',
  poster_id: 'p1',
  username: 'Lee',
  location: 'Baltimore, MD',
  ...over,
});
const settle = () => act(async () => {});

describe('the detail sheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetById.mockResolvedValue(stored());
  });

  const open = async (props: object = {}) => {
    const r = render(<BountyDetailModal bounty={{ ...card, ...props } as never} onClose={jest.fn()} />);
    await settle();
    return r;
  };
  const change = async (over: object) => {
    mockGetById.mockResolvedValue(stored(over));
    await act(async () => mockLive.current.onChange());
  };

  it('watches its own bounty', async () => {
    await open();
    expect(mockLive.current).toMatchObject({
      enabled: true,
      watch: [{ table: 'bounties', filter: 'id=eq.job-1' }],
    });
  });

  it('follows an edit to the reward, title, description, place and poster name', async () => {
    const r = await open();
    expect(r.getByText('of $30 · 8% fee')).toBeTruthy();
    expect(r.getByText('$27.60')).toBeTruthy();
    await change({
      title: 'Mow both lawns',
      amount: 55,
      description: 'Front and back',
      location: 'Towson, MD',
      username: 'Lee K',
    });
    expect(r.getByText('of $55 · 8% fee')).toBeTruthy();
    expect(r.getByText('$50.60')).toBeTruthy();
    expect(r.queryByText('$27.60')).toBeNull();
    expect(r.getByText('Mow both lawns')).toBeTruthy();
    expect(r.getByText('Front and back')).toBeTruthy();
    expect(r.getByText('Towson, MD')).toBeTruthy();
    expect(r.getByText('Lee K')).toBeTruthy();
  });

  it('keeps the offer being written', async () => {
    const r = await open();
    fireEvent.press(r.getByText('Offer to do this job'));
    fireEvent.changeText(r.getByTestId('offer-message-input'), 'I can do it on Sunday');
    await change({ amount: 55 });
    expect(r.getByTestId('offer-message-input').props.value).toBe('I can do it on Sunday');
  });

  it('a slow earlier read cannot replace a later one', async () => {
    const r = await open();
    let slow!: (b: unknown) => void;
    mockGetById.mockReturnValueOnce(new Promise(resolve => (slow = resolve)));
    act(() => mockLive.current.onChange());
    await change({ amount: 70 });
    await act(async () => slow(stored({ amount: 60 })));
    expect(r.getByText('of $70 · 8% fee')).toBeTruthy();
  });

  it('a failed re-read keeps what is shown', async () => {
    const r = await open();
    mockGetById.mockRejectedValue(new Error('offline'));
    await act(async () => mockLive.current.onChange());
    expect(r.getByText('Front yard only')).toBeTruthy();
  });

  it('reads once on opening, however often its card re-renders', async () => {
    const r = await open();
    for (let i = 0; i < 3; i++) {
      r.rerender(<BountyDetailModal bounty={{ ...card } as never} onClose={jest.fn()} />);
    }
    await settle();
    expect(mockGetById).toHaveBeenCalledTimes(1);
  });
});

describe.each([
  ['featured', BountyFeaturedItem],
  ['grid', BountyGridItem],
])('the %s card', (_name, Card: any) => {
  const photo = JSON.stringify([
    { id: 'a', remoteUri: 'https://cdn.example/x.jpg', mimeType: 'image/jpeg' },
  ]);
  const props = {
    ...card,
    location: 'Baltimore, MD',
    description: 'Front yard only',
    isForHonor: false,
    work_type: 'in_person',
    poster_avatar: null,
    categoryColor: '#123456',
    categoryLabel: 'Labor',
    attachments_json: photo,
  };

  it.each([
    ['title', { title: 'New title' }, 'New title'],
    ['reward', { price: 55 }, '$55'],
    ['description', { description: 'Both yards' }, 'Both yards'],
    ['place', { location: 'Towson, MD', distance: null }, 'Towson, MD'],
    ['online', { work_type: 'online' }, 'Online'],
    ['honor', { isForHonor: true }, 'For Honor'],
    ['category', { categoryLabel: 'Design' }, 'Design'],
    ['poster name', { username: 'Lee K' }, '@Lee K'],
  ])('shows a changed %s', (_field, over, text) => {
    const r = render(<Card {...props} />);
    r.rerender(<Card {...props} {...over} />);
    expect(r.getByText(text)).toBeTruthy();
  });

  it('shows the cover photo, and drops it when it is removed', () => {
    const r = render(<Card {...props} />);
    expect(r.getByTestId('cover').props.source).toEqual({ uri: 'https://cdn.example/x.jpg' });
    r.rerender(<Card {...props} attachments_json="[]" />);
    expect(r.queryByTestId('cover')).toBeNull();
  });
});
