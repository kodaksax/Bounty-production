/**
 * My Jobs (app/tabs/my-jobs-screen.tsx) end to end against mocked services:
 * the featured job, Who offered (with its analytics gate), switching, the
 * manage actions moved over from the old Inbox (edit, take down, discard,
 * archive, withdraw), the empty and error states, and links that ask for a
 * side.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockPush = jest.fn();
const mockGetByUserId = jest.fn();
const mockUpdate = jest.fn();
const mockHunterRequests = jest.fn();
const mockBatch = jest.fn();
const mockGetAll = jest.fn();
const mockPlan = jest.fn();
const mockCancel = jest.fn();
const mockWithdraw = jest.fn();
const mockDiscard = jest.fn();
const mockWithdrawnOffers = jest.fn();
const mockListViews = jest.fn((_args: { enabled: boolean }) => ({}));
let mockConversations: unknown[] = [];
const mockStore = new Map<string, string>();

jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => 'me' }));
jest.mock('../../hooks/useApplicationListViews', () => ({
  useApplicationListViews: (args: { enabled: boolean }) => mockListViews(args),
}));
jest.mock('../../hooks/useConversations', () => ({
  useConversations: () => ({
    conversations: mockConversations,
    totalUnreadCount: 3,
    loading: false,
    refresh: jest.fn().mockResolvedValue(undefined),
  }),
}));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/wallet-context', () => ({ useWallet: () => ({ refundEscrow: jest.fn() }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn(), back: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
jest.mock('lib/services/bounty-service', () => ({
  bountyService: {
    // My Jobs loads posted jobs with getAll({ userId, throwOnError }).
    getAll: (...a: unknown[]) => mockGetByUserId(...a),
    getFundingModes: jest.fn().mockResolvedValue(new Map()),
    update: (...a: unknown[]) => mockUpdate(...a),
  },
}));
jest.mock('lib/services/bounty-request-service', () => ({
  bountyRequestService: {
    getAllWithDetails: (...a: unknown[]) => mockHunterRequests(...a),
    getAllWithDetailsBatch: (...a: unknown[]) => mockBatch(...a),
    getAll: (...a: unknown[]) => mockGetAll(...a),
  },
}));
jest.mock('lib/services/dispute-service', () => ({
  disputeService: { getOpenDisputeBountyIds: jest.fn().mockResolvedValue(new Set()) },
}));
jest.mock('lib/services/cancellation-service', () => ({
  cancellationService: { getPendingCancellationsForBounties: jest.fn().mockResolvedValue(new Map()) },
}));
jest.mock('lib/services/completion-service', () => ({
  completionService: { getLatestSubmissionsForBounties: jest.fn().mockResolvedValue(new Map()) },
}));
jest.mock('lib/services/application-withdrawal', () => ({
  withdrawApplication: (...a: unknown[]) => mockWithdraw(...a),
  discardApplication: (...a: unknown[]) => mockDiscard(...a),
}));
jest.mock('../../lib/services/withdrawn-offers', () => ({
  fetchMyWithdrawnOffers: () => mockWithdrawnOffers(),
}));
jest.mock('../../lib/services/bounty-cancel-refund', () => ({
  ...jest.requireActual('../../lib/services/bounty-cancel-refund'),
  planCancelRefund: (...a: unknown[]) => mockPlan(...a),
  cancelAndRefundBounty: (...a: unknown[]) => mockCancel(...a),
}));
jest.mock('../../lib/supabase', () => {
  const channel: any = { on: jest.fn(() => channel), subscribe: jest.fn(() => channel) };
  return { supabase: { channel: jest.fn(() => channel), removeChannel: jest.fn() }, isSupabaseConfigured: true };
});
jest.mock('../../lib/storage', () => ({
  storage: {
    getItem: async (k: string) => mockStore.get(k) ?? null,
    setItem: async (k: string, v: string) => void mockStore.set(k, v),
    removeItem: async (k: string) => void mockStore.delete(k),
  },
}));
jest.mock('../../lib/toast', () => ({ showToast: jest.fn() }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/ui/skeleton-loaders', () => ({ FeaturedJobSkeleton: () => null }));
jest.mock('../../components/ui/branding-logo', () => ({ BrandingLogo: () => null }));
jest.mock('../../components/offline-status-badge', () => ({ OfflineStatusBadge: () => null }));
jest.mock('../../components/edit-posting-modal', () => {
  const { Text } = require('react-native');
  // Pressing it closes it, as Cancel does.
  return {
    EditPostingModal: ({ bounty, onClose }: { bounty: { title: string }; onClose: () => void }) => (
      <Text onPress={onClose}>{`Editing ${bounty.title}`}</Text>
    ),
  };
});

// The global react-native mock renders Modal children whether or not it is
// visible, and FlatList never calls renderItem; give this suite versions that
// behave like the real ones for what it checks.
{
  const RN = require('react-native');
  RN.Modal = ({ visible, children }: { visible: boolean; children: React.ReactNode }) =>
    visible ? React.createElement('Modal', {}, children) : null;
  RN.FlatList = function MiniFlatList({ data = [], renderItem, keyExtractor, ListEmptyComponent }: any) {
    if (data.length === 0 && ListEmptyComponent) {
      return React.isValidElement(ListEmptyComponent) ? ListEmptyComponent : React.createElement(ListEmptyComponent);
    }
    return React.createElement(
      'FlatList',
      {},
      data.map((item: any, index: number) =>
        React.createElement(React.Fragment, { key: keyExtractor ? keyExtractor(item, index) : index }, renderItem({ item, index }))
      )
    );
  };
}

import { MyJobsScreen } from '../../app/tabs/my-jobs-screen';
import { BountyRefundFailedError } from '../../lib/services/bounty-cancel-refund';
import { resetRemovedBountiesRegistry } from '../../lib/utils/bounty-visibility';
import { ROUTES } from '../../lib/routes';

const now = new Date().toISOString();
const GARAGE = { id: 'b-garage', status: 'open', title: 'Clear the garage', amount: 60, poster_id: 'me', created_at: now };
const LEAVES = { id: 'b-leaves', status: 'open', title: 'Rake leaves', amount: 20, poster_id: 'me', created_at: now };
const offer = (hunter: string, name: string) => ({
  id: `r-${hunter}`,
  bounty_id: 'b-garage',
  hunter_id: hunter,
  status: 'pending',
  created_at: now,
  message: `Hi, I'm ${name}`,
  profile: { username: name, avatar: null },
});

let alertSpy: jest.SpyInstance;

/** Presses a button on the most recent Alert. */
function pressAlert(text: string) {
  const call = alertSpy.mock.calls.at(-1)!;
  const button = (call[2] ?? []).find((b: { text: string }) => b.text === text);
  if (!button) throw new Error(`No "${text}" button on alert "${call[0]}"`);
  return act(async () => {
    await button.onPress?.();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  // Taking a job down marks it removed in a module-level registry.
  resetRemovedBountiesRegistry();
  mockStore.clear();
  mockConversations = [];
  alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockGetByUserId.mockResolvedValue([GARAGE, LEAVES]);
  mockHunterRequests.mockResolvedValue([]);
  mockBatch.mockResolvedValue([offer('h1', 'Ana'), offer('h2', 'Ben')]);
  mockGetAll.mockResolvedValue([]);
  mockUpdate.mockImplementation(async (id: string, patch: object) => ({ id, ...patch }));
  mockPlan.mockResolvedValue({ refundAmount: 0, destination: null });
  mockCancel.mockResolvedValue({});
  mockWithdraw.mockResolvedValue({ applicationId: 'r' });
  mockWithdrawnOffers.mockResolvedValue([]);
});

async function renderMyJobs(props: Partial<React.ComponentProps<typeof MyJobsScreen>> = {}) {
  const setActiveScreen = jest.fn();
  const view = render(<MyJobsScreen setActiveScreen={setActiveScreen} {...props} />);
  await waitFor(() => expect(mockGetByUserId).toHaveBeenCalled());
  return { view, setActiveScreen };
}

describe('My Jobs — the featured job', () => {
  it('features the job with offers, and the CTA opens its workspace (F.1 → C)', async () => {
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    expect(within(card).getByText('Clear the garage')).toBeTruthy();
    expect(within(card).getByText('2 people want to help')).toBeTruthy();
    expect(screen.getByText("Here's the job that needs you today.")).toBeTruthy();
    // Poster-only account: no side labels.
    expect(screen.queryByTestId('side-label-posted')).toBeNull();
    // The applicants sheet is closed, so nothing counts as viewed yet.
    expect(mockListViews.mock.calls.every(([args]) => args.enabled === false)).toBe(true);

    fireEvent.press(within(card).getByText('See each person'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/postings/[bountyId]', params: { bountyId: 'b-garage' } });
  });

  it('features the newest job, and says when an older one needs the user', async () => {
    const day = 86_400_000;
    mockGetByUserId.mockResolvedValue([
      { ...GARAGE, created_at: new Date(Date.now() - 2 * day).toISOString() },
      { ...LEAVES, created_at: new Date(Date.now() - day).toISOString() },
    ]);
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    expect(within(card).getByText('Rake leaves')).toBeTruthy();
    expect(screen.getByText('Another job needs you.')).toBeTruthy();
  });

  it('Who offered (from a link) opens each person in the workspace', async () => {
    await renderMyJobs({ initialTab: 'requests' });
    const sheet = await screen.findByTestId('applicants-sheet');
    // E2E-19: the hint once read "then then choose one".
    expect(within(sheet).getByText('Look at each person, then choose one.')).toBeTruthy();
    expect(screen.getByText('“Hi, I\'m Ana”')).toBeTruthy();
    expect(mockListViews.mock.calls.at(-1)![0].enabled).toBe(true);
    // An applicant's row never offers to delete the whole job (audit 2026-11-14, fix 5).
    expect(within(sheet).queryByText('Take this job down')).toBeNull();
    fireEvent(within(sheet).getByTestId('applicant-row-h1'), 'longPress');
    expect(mockCancel).not.toHaveBeenCalled();
    fireEvent.press(screen.getByTestId('applicant-row-h1'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/postings/[bountyId]', params: { bountyId: 'b-garage', person: 'r-h1' } });
  });

  it('when the main action is a message, "See the job" opens the workspace (G)', async () => {
    mockGetByUserId.mockResolvedValue([{ ...GARAGE, status: 'in_progress', accepted_by: 'ada' }]);
    mockBatch.mockResolvedValue([]);
    mockConversations = [{ id: 'c', bountyId: 'b-garage', isGroup: false, name: 'Ada R.', participantIds: ['me', 'ada'], lastMessage: 'Saturday at 9', unread: 0 }];
    await renderMyJobs();
    expect(await screen.findByText('Message Ada')).toBeTruthy();
    fireEvent.press(screen.getByTestId('featured-job-open'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/postings/[bountyId]', params: { bountyId: 'b-garage' } });
  });

  it('the header keeps the way into every conversation', async () => {
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('my-jobs-messages'));
    expect(mockPush).toHaveBeenCalledWith(ROUTES.TABS.MESSENGER);
    expect(screen.getByLabelText('Messages, 3 unread')).toBeTruthy();
  });

  it('labels each side when the account has jobs on both', async () => {
    const tv = { id: 'b-tv', status: 'in_progress', title: 'Mount a TV', amount: 80, poster_id: 'jordan', username: 'Jordan K.', accepted_by: 'me', created_at: now };
    mockHunterRequests.mockResolvedValue([{ id: 'r-tv', bounty_id: 'b-tv', hunter_id: 'me', status: 'accepted', created_at: now, bounty: tv }]);
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    await waitFor(() => expect(within(card).getByTestId('side-label-doing')).toBeTruthy());
  });
});

// #1166: the job's time was on the feed card and then nowhere else.
describe('My Jobs — when the job is', () => {
  const TV = { id: 'b-tv', title: 'Mount a TV', amount: 80, poster_id: 'jordan', username: 'Jordan K.', accepted_by: 'me', created_at: now, schedule_type: 'asap', timeline: '' };

  it('poster: the card says it, and a screen reader hears it with the job', async () => {
    mockGetByUserId.mockResolvedValue([{ ...GARAGE, schedule_type: 'flexible', timeline: '' }]);
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    expect(within(card).getByText('Flexible schedule')).toBeTruthy();
    expect(within(card).getByTestId('featured-job-body').props.accessibilityLabel).toContain(
      'Clear the garage. Flexible schedule.'
    );
  });

  it('helper: the card says it on the job they are doing', async () => {
    mockGetByUserId.mockResolvedValue([]);
    mockBatch.mockResolvedValue([]);
    mockHunterRequests.mockResolvedValue([{ id: 'r-tv', bounty_id: 'b-tv', hunter_id: 'me', status: 'accepted', created_at: now, bounty: { ...TV, status: 'in_progress' } }]);
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    await waitFor(() => expect(within(card).getByText('Needed ASAP')).toBeTruthy());
  });

  it('a finished job is not "needed ASAP"', async () => {
    mockGetByUserId.mockResolvedValue([{ ...GARAGE, status: 'completed', accepted_by: 'ada', completed_at: now, schedule_type: 'asap', timeline: '' }]);
    mockBatch.mockResolvedValue([]);
    await renderMyJobs();
    await waitFor(() => expect(screen.getByText('Clear the garage')).toBeTruthy());
    expect(screen.queryByText('Needed ASAP')).toBeNull();
  });

  it('a job with no time given gets no empty row', async () => {
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    expect(within(card).queryByTestId('featured-job-when')).toBeNull();
  });
});

// #1213: a job with no photo got a tall empty band with one outline icon in
// the middle, which read as an image that failed to load. Without a photo the
// band is only as tall as its pills; a photo still gets the full height.
describe('My Jobs — the photo band', () => {
  // The jest setup stubs StyleSheet.flatten, so merge the style arrays here.
  const merge = (style: any): Record<string, any> =>
    Array.isArray(style) ? Object.assign({}, ...style.map(merge)) : style || {};
  const heroHeight = async () => {
    const card = await screen.findByTestId('featured-job-card');
    return merge(within(card).getByTestId('featured-job-hero').props.style).height;
  };

  it('no photo: the band shrinks to its pills, the icon moves to the side', async () => {
    await renderMyJobs();
    const { minHeroHeight } = require('../../components/my-jobs/featured-job-card');
    expect([minHeroHeight(false), minHeroHeight(true)]).toContain(await heroHeight());
    const card = await screen.findByTestId('featured-job-card');
    expect(within(card).getByTestId('featured-job-category-icon')).toBeTruthy();
  });

  it('a photo keeps the tall band', async () => {
    const photo = JSON.stringify([{ remoteUri: 'https://cdn.example/garage.jpg', mimeType: 'image/jpeg' }]);
    mockGetByUserId.mockResolvedValue([{ ...GARAGE, attachments_json: photo }, LEAVES]);
    await renderMyJobs();
    const { minHeroHeight } = require('../../components/my-jobs/featured-job-card');
    const card = await screen.findByTestId('featured-job-card');
    await waitFor(() => expect(within(card).queryByTestId('featured-job-category-icon')).toBeNull());
    expect(await heroHeight()).toBeGreaterThan(minHeroHeight(true));
  });
});

describe('My Jobs — the card itself opens the job (E2E-15)', () => {
  const TV = { id: 'b-tv', status: 'in_progress', title: 'Mount a TV', amount: 80, poster_id: 'jordan', username: 'Jordan K.', accepted_by: 'me', created_at: now };

  it("poster: tapping the photo or the words opens the job's page", async () => {
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    fireEvent.press(within(card).getByText('Clear the garage'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/postings/[bountyId]', params: { bountyId: 'b-garage' } });
  });

  it('the photo is part of the same tap target', async () => {
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    fireEvent.press(within(card).getByTestId('featured-job-flag'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/postings/[bountyId]', params: { bountyId: 'b-garage' } });
  });

  it("helper: tapping the words opens the helper's side of the job", async () => {
    mockGetByUserId.mockResolvedValue([]);
    mockBatch.mockResolvedValue([]);
    mockHunterRequests.mockResolvedValue([{ id: 'r-tv', bounty_id: 'b-tv', hunter_id: 'me', status: 'accepted', created_at: now, bounty: TV }]);
    await renderMyJobs();
    const card = await screen.findByTestId('featured-job-card');
    await waitFor(() => expect(within(card).getByText('Mount a TV')).toBeTruthy());
    fireEvent.press(within(card).getByTestId('featured-job-status'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/in-progress/[bountyId]/hunter', params: { bountyId: 'b-tv' } });
  });

  it('the main button still does its own thing, once', async () => {
    mockGetByUserId.mockResolvedValue([{ ...GARAGE, status: 'in_progress', accepted_by: 'ada' }]);
    mockBatch.mockResolvedValue([]);
    mockConversations = [{ id: 'c', bountyId: 'b-garage', isGroup: false, name: 'Ada R.', participantIds: ['me', 'ada'], lastMessage: 'Saturday at 9', unread: 0 }];
    await renderMyJobs();
    // The main button goes to the chat, not the job page.
    fireEvent.press(await screen.findByText('Message Ada'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush.mock.calls[0][0]).toMatchObject({ pathname: '/tabs/bounty-thread/[bountyId]' });
  });

  it('"Other options" and its actions still work without leaving the tab', async () => {
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('featured-job-options'));
    expect(screen.getByTestId('featured-job-options').props.accessibilityState).toMatchObject({ expanded: true });
    // Offers are in, so the job page's add-only sheet (#1049), not the editor.
    fireEvent.press(screen.getByTestId('manage-action-add_details'));
    expect(mockPush).toHaveBeenCalledTimes(1);
    expect(mockPush.mock.calls[0][0]).toMatchObject({
      pathname: '/postings/[bountyId]',
      params: { bountyId: 'b-garage', openEdit: 'true' },
    });
  });

  it('a screen reader hears the card as one button with the whole story', async () => {
    await renderMyJobs();
    const body = await screen.findByTestId('featured-job-body');
    expect(body.props.accessibilityRole).toBe('button');
    expect(body.props.accessibilityLabel).toContain('Clear the garage.');
    expect(body.props.accessibilityLabel).toContain('2 people want to help');
    expect(body.props.accessibilityHint).toBe('Opens the job.');
  });
});

describe('My Jobs — switching', () => {
  it('lists every job and remembers a pick', async () => {
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    const sheet = await screen.findByTestId('job-switcher-sheet');
    expect(within(sheet).getByText('Rake leaves')).toBeTruthy();
    fireEvent.press(within(sheet).getByText('Rake leaves'));
    await waitFor(() => expect(within(screen.getByTestId('featured-job-card')).getByText('Rake leaves')).toBeTruthy());
    expect(screen.getByText('You picked this job.')).toBeTruthy();
    await waitFor(() => expect(mockStore.get('@bounty/my_jobs_featured_pick/me')).toContain('posted:b-leaves'));
  });
});

describe('My Jobs — managing a job', () => {
  async function openLeavesMenu() {
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    fireEvent.press(await screen.findByTestId('switcher-more-posted:b-leaves'));
  }

  it('take down asks first, refunds once, then removes', async () => {
    await openLeavesMenu();
    fireEvent.press(screen.getByTestId('manage-action-take_down'));
    const yes = await screen.findByTestId('confirm-dialog-yes');
    // The question names the job, so the poster can tell which one goes.
    expect(screen.getByText('Take down \u201cRake leaves\u201d?')).toBeTruthy();
    expect(screen.getByText(/\u201cRake leaves\u201d will be removed from Bounty\./)).toBeTruthy();
    expect(screen.getByLabelText("Your money. You haven't been charged, so there's nothing to refund.")).toBeTruthy();
    expect(mockCancel).not.toHaveBeenCalled();

    let release!: () => void;
    mockCancel.mockReturnValueOnce(new Promise<void>((r) => (release = r)));
    // A double tap refunds once.
    fireEvent.press(yes);
    fireEvent.press(yes);
    await act(async () => release());
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(mockCancel.mock.calls[0][0]).toMatchObject({ id: 'b-leaves' });
  });

  it('a failed refund stops the take-down', async () => {
    mockCancel.mockRejectedValueOnce(new BountyRefundFailedError('nope' as never));
    await openLeavesMenu();
    fireEvent.press(screen.getByTestId('manage-action-take_down'));
    const callsBefore = mockGetByUserId.mock.calls.length;
    const yes = await screen.findByTestId('confirm-dialog-yes');
    await act(async () => fireEvent.press(yes));
    expect(alertSpy.mock.calls.at(-1)![0]).toBe('Refund failed');
    // Not reloaded as if it were gone.
    expect(mockGetByUserId.mock.calls.length).toBe(callsBefore);
  });

  it('edit opens the edit form for a job nobody has offered on', async () => {
    await openLeavesMenu();
    fireEvent.press(screen.getByTestId('manage-action-edit'));
    expect(await screen.findByText('Editing Rake leaves')).toBeTruthy();
  });

  it('a job with offers offers "Add details" on its page instead of the editor (#1049)', async () => {
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('featured-job-options'));
    expect(screen.queryByTestId('manage-action-edit')).toBeNull();
    fireEvent.press(screen.getByTestId('manage-action-add_details'));
    expect(mockPush.mock.calls.at(-1)![0]).toMatchObject({
      pathname: '/postings/[bountyId]',
      params: { bountyId: 'b-garage', openEdit: 'true' },
    });
    expect(screen.queryByText('Editing Clear the garage')).toBeNull();
  });

  it('a cancelled job can be removed, a finished one archived', async () => {
    mockGetByUserId.mockResolvedValue([
      { ...LEAVES, status: 'cancelled' },
      { ...GARAGE, status: 'completed', accepted_by: 'ada' },
    ]);
    mockBatch.mockResolvedValue([]);
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    fireEvent.press(await screen.findByTestId('switcher-finished-toggle'));

    fireEvent.press(screen.getByTestId('switcher-more-posted:b-leaves'));
    fireEvent.press(screen.getByTestId('manage-action-discard_cancelled'));
    await pressAlert('Remove');
    expect(mockUpdate).toHaveBeenCalledWith('b-leaves', { status: 'deleted' });

    // Only the just-finished job is left, featured; it archives from Other options.
    await waitFor(() => expect(screen.queryByTestId('other-jobs-bar')).toBeNull());
    fireEvent.press(screen.getByTestId('featured-job-options'));
    fireEvent.press(screen.getByTestId('manage-action-archive'));
    await pressAlert('Archive');
    expect(mockUpdate).toHaveBeenCalledWith('b-garage', { status: 'archived' });
  });
});

// #1148: every action closed the list, so clearing three finished jobs meant
// opening it, opening Finished and finding your place three times.
describe('My Jobs — tidying up from the list', () => {
  const FENCE = { id: 'b-fence', status: 'cancelled', title: 'Paint the fence', amount: 30, poster_id: 'me', created_at: now };
  const listOpen = () => screen.queryByTestId('job-switcher-sheet') !== null;
  /** The titles in the list, top to bottom. */
  const rows = () =>
    within(screen.getByTestId('job-switcher-sheet'))
      .getAllByTestId(/^switcher-row-/)
      .map((row) => row.props.testID.replace(/^switcher-row-posted:/, ''));

  it('several finished jobs go one after another, with the list and its group still open', async () => {
    mockGetByUserId.mockResolvedValue([GARAGE, { ...LEAVES, status: 'cancelled' }, FENCE]);
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    fireEvent.press(await screen.findByTestId('switcher-finished-toggle'));
    expect(rows().sort()).toEqual(['b-fence', 'b-garage', 'b-leaves']);

    for (const id of ['b-leaves', 'b-fence']) {
      fireEvent.press(screen.getByTestId(`switcher-more-posted:${id}`));
      fireEvent.press(screen.getByTestId('manage-action-discard_cancelled'));
      expect(listOpen()).toBe(true);
      await pressAlert('Remove');
      expect(listOpen()).toBe(true);
      expect(screen.queryByTestId(`switcher-row-posted:${id}`)).toBeNull();
    }
    expect(mockUpdate.mock.calls.map(([id]) => id)).toEqual(['b-leaves', 'b-fence']);
    expect(rows()).toEqual(['b-garage']);
  });

  it('taking a job down asks over the list, and returns to it', async () => {
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    fireEvent.press(await screen.findByTestId('switcher-more-posted:b-leaves'));
    fireEvent.press(screen.getByTestId('manage-action-take_down'));
    // Inside the sheet: iOS won't present a second modal beside it.
    const yes = await within(screen.getByTestId('job-switcher-sheet')).findByTestId('confirm-dialog-yes');
    expect(screen.getAllByTestId('confirm-dialog-yes')).toHaveLength(1);
    await act(async () => fireEvent.press(yes));
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(listOpen()).toBe(true);
    expect(screen.queryByTestId('switcher-row-posted:b-leaves')).toBeNull();
  });

  it('the editor is a page of its own: the list steps aside and comes back', async () => {
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    fireEvent.press(await screen.findByTestId('switcher-more-posted:b-leaves'));
    fireEvent.press(screen.getByTestId('manage-action-edit'));
    expect(listOpen()).toBe(false);
    fireEvent.press(await screen.findByText('Editing Rake leaves'));
    expect(await screen.findByTestId('job-switcher-sheet')).toBeTruthy();
    expect(screen.queryByText('Editing Rake leaves')).toBeNull();
  });

  it('an edit started from the card does not open the list afterwards', async () => {
    mockGetByUserId.mockResolvedValue([LEAVES]);
    mockBatch.mockResolvedValue([]);
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('featured-job-options'));
    fireEvent.press(screen.getByTestId('manage-action-edit'));
    fireEvent.press(await screen.findByText('Editing Rake leaves'));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    expect(listOpen()).toBe(false);
  });

  it('the job being viewed comes first, marked, even when it is a finished one', async () => {
    mockGetByUserId.mockResolvedValue([GARAGE, { ...LEAVES, status: 'cancelled' }, FENCE]);
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    expect(rows()[0]).toBe('b-garage');
    fireEvent.press(await screen.findByTestId('switcher-finished-toggle'));
    fireEvent.press(within(screen.getByTestId('switcher-row-posted:b-fence')).getByText('Paint the fence'));
    await waitFor(() => expect(within(screen.getByTestId('featured-job-card')).getByText('Paint the fence')).toBeTruthy());

    fireEvent.press(screen.getByTestId('other-jobs-bar'));
    const sheet = within(await screen.findByTestId('job-switcher-sheet'));
    expect(sheet.getByText('Currently viewing')).toBeTruthy();
    expect(rows()[0]).toBe('b-fence');
    // Once, not again in its own group.
    expect(rows().filter((id) => id === 'b-fence')).toHaveLength(1);
    expect(sheet.getByLabelText(/^Paint the fence\..*Currently viewing$/).props.accessibilityState).toEqual({ selected: true });
  });
});

describe('My Jobs — your offers', () => {
  it('withdraws a waiting offer after confirming', async () => {
    mockGetByUserId.mockResolvedValue([])
    mockBatch.mockResolvedValue([])
    const wardrobe = { id: 'b-wardrobe', status: 'open', title: 'Assemble a wardrobe', amount: 50, poster_id: 'sofia', username: 'Sofia L.', created_at: now };
    mockHunterRequests.mockResolvedValue([{ id: 'r-w', bounty_id: 'b-wardrobe', hunter_id: 'me', status: 'pending', created_at: now, bounty: wardrobe }]);
    await renderMyJobs();
    // Only an offer: nothing is featured, and nothing needs you.
    expect(await screen.findByTestId('my-jobs-nothing')).toBeTruthy();
    fireEvent.press(screen.getByTestId('other-jobs-bar'));
    fireEvent.press(await screen.findByTestId('offer-action-withdraw-b-wardrobe'));
    expect(screen.getByText('Withdraw your offer?')).toBeTruthy();
    await act(async () => fireEvent.press(screen.getByTestId('confirm-dialog-yes')));
    expect(mockWithdraw).toHaveBeenCalledWith({ bountyId: 'b-wardrobe', currentUserId: 'me', surface: 'inbox' });
  });
});

describe('My Jobs — an offer opens its own screen', () => {
  it.each(['pending', 'rejected'])('%s', async (status) => {
    mockGetByUserId.mockResolvedValue([]);
    mockBatch.mockResolvedValue([]);
    const sofa = { id: 'b-sofa', status: 'open', title: 'Carry a sofa', amount: 40, poster_id: 'dan', username: 'Dan P.', created_at: now };
    mockHunterRequests.mockResolvedValue([{ id: 'r-s', bounty_id: 'b-sofa', hunter_id: 'me', status, created_at: now, bounty: sofa }]);
    await renderMyJobs();
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    fireEvent.press(await screen.findByTestId('offer-open-b-sofa'));
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/in-progress/[bountyId]/hunter', params: { bountyId: 'b-sofa' } });
  });
});

describe('My Jobs — the offers row', () => {
  it('with one job and some offers, the bar opens Your offers as it says', async () => {
    mockGetByUserId.mockResolvedValue([LEAVES]);
    mockBatch.mockResolvedValue([]);
    const wardrobe = { id: 'b-wardrobe', status: 'open', title: 'Assemble a wardrobe', amount: 50, poster_id: 'sofia', username: 'Sofia L.', created_at: now };
    mockHunterRequests.mockResolvedValue([{ id: 'r-w', bounty_id: 'b-wardrobe', hunter_id: 'me', status: 'pending', created_at: now, bounty: wardrobe }]);
    await renderMyJobs();
    const bar = await screen.findByTestId('other-jobs-bar');
    expect(within(bar).getByText('Your offers · 1 waiting')).toBeTruthy();
    fireEvent.press(bar);
    expect(await screen.findByTestId('your-offers-sheet')).toBeTruthy();
    expect(screen.queryByTestId('job-switcher-sheet')).toBeNull();
  });
});

describe('My Jobs — a failed reload keeps what was shown', () => {
  it('keeps the jobs and says it could not load', async () => {
    await renderMyJobs();
    await screen.findByTestId('featured-job-card');
    mockGetByUserId.mockRejectedValue(new Error('offline'));
    await act(async () => {
      await screen.getByTestId('my-jobs-scroll').props.refreshControl.props.onRefresh();
    });
    expect(screen.getByTestId('featured-job-card')).toBeTruthy();
    expect(screen.getByText("We couldn't load your jobs.")).toBeTruthy();
    expect(screen.queryByTestId('my-jobs-empty')).toBeNull();
  });
});

describe('My Jobs — empty, error and links', () => {
  it('a brand-new account sees how it works and can post', async () => {
    mockGetByUserId.mockResolvedValue([]);
    mockBatch.mockResolvedValue([]);
    const { setActiveScreen } = await renderMyJobs();
    fireEvent.press(await screen.findByTestId('my-jobs-post-first'));
    expect(setActiveScreen).toHaveBeenCalledWith('postings');
  });

  it('someone who came to earn is shown the way to work, not only how to post (#1198)', async () => {
    mockGetByUserId.mockResolvedValue([]);
    mockBatch.mockResolvedValue([]);
    const { setActiveScreen } = await renderMyJobs();
    fireEvent.press(await screen.findByTestId('my-jobs-find-work'));
    expect(setActiveScreen).toHaveBeenCalledWith('bounty');
    expect(screen.getByText('Get something done, or find work nearby.')).toBeTruthy();
    expect(screen.queryByText('Nothing posted yet')).toBeNull();
  });

  it("couldn't load: says nothing changed, and Try again reloads", async () => {
    mockGetByUserId.mockRejectedValue(new Error('offline'));
    await renderMyJobs();
    expect(await screen.findByText('Nothing about your jobs has changed.')).toBeTruthy();
    const before = mockGetByUserId.mock.calls.length;
    await act(async () => fireEvent.press(screen.getByTestId('my-jobs-retry')));
    expect(mockGetByUserId.mock.calls.length).toBeGreaterThan(before);
  });

  it('a "requests" link (new offer, Review hunters) opens Who offered', async () => {
    await renderMyJobs({ initialTab: 'requests' });
    expect(await screen.findByTestId('applicants-sheet')).toBeTruthy();
  });

  it('a link naming a job opens that job, not the first one with offers', async () => {
    mockBatch.mockResolvedValue([
      offer('h1', 'Ana'),
      { ...offer('h9', 'Zed'), id: 'r-h9', bounty_id: 'b-leaves' },
    ]);
    await renderMyJobs({ initialTab: 'requests', linkBountyId: 'b-leaves' });
    const sheet = await screen.findByTestId('applicants-sheet');
    expect(within(sheet).getByText('Rake leaves')).toBeTruthy();
    expect(within(sheet).getByTestId('applicant-row-h9')).toBeTruthy();
    expect(within(sheet).queryByTestId('applicant-row-h1')).toBeNull();
  });

  it('a bounty posted after the tab loaded is read again and shown, not the most urgent one', async () => {
    const NEW = { id: 'b-new', status: 'open', title: 'Hang a shelf', amount: 40, poster_id: 'me', created_at: now };
    mockGetByUserId.mockReset();
    mockGetByUserId.mockResolvedValueOnce([GARAGE, LEAVES]).mockResolvedValue([GARAGE, LEAVES, NEW]);
    await renderMyJobs({ initialTab: 'myPostings', linkBountyId: 'b-new' });
    await waitFor(() => expect(within(screen.getByTestId('featured-job-card')).getByText('Hang a shelf')).toBeTruthy());
    expect(within(screen.getByTestId('featured-job-card')).getByText('Manage bounty')).toBeTruthy();
    expect(mockGetByUserId).toHaveBeenCalledTimes(2);
  });

  it('a link to a bounty that is gone is read again once, then the tab settles', async () => {
    await renderMyJobs({ initialTab: 'myPostings', linkBountyId: 'b-gone' });
    await waitFor(() => expect(mockGetByUserId).toHaveBeenCalledTimes(2));
    expect(within(await screen.findByTestId('featured-job-card')).getByText('Clear the garage')).toBeTruthy();
    expect(mockGetByUserId).toHaveBeenCalledTimes(2);
  });

  it('reports no view while another page still covers the tab', async () => {
    const { analyticsService } = require('../../lib/services/analytics-service');
    const track = jest.spyOn(analyticsService, 'trackEvent').mockResolvedValue(undefined);
    const viewed = () => track.mock.calls.filter(([event]) => event === 'featured_job_viewed').length;
    const { view } = await renderMyJobs({ isCovered: true });
    await screen.findByTestId('featured-job-card');
    expect(viewed()).toBe(0);
    view.rerender(<MyJobsScreen setActiveScreen={jest.fn()} isActive />);
    await waitFor(() => expect(viewed()).toBe(1));
    track.mockRestore();
  });

  it("a link's choice is shown, never saved over the user's own pick", async () => {
    mockStore.set('@bounty/my_jobs_featured_pick/me', JSON.stringify({ key: 'posted:b-garage', newestAtPick: now, finishedAtPick: false }));
    await renderMyJobs({ initialTab: 'myPostings', linkBountyId: 'b-leaves' });
    await waitFor(() => expect(within(screen.getByTestId('featured-job-card')).getByText('Rake leaves')).toBeTruthy());
    expect(screen.queryByText('You picked this job.')).toBeNull();
    expect(mockStore.get('@bounty/my_jobs_featured_pick/me')).toContain('posted:b-garage');
  });

  it('waits until the tab is showing before opening Who offered', async () => {
    const { view } = await renderMyJobs({ initialTab: 'requests', isActive: false });
    await screen.findByTestId('featured-job-card');
    expect(screen.queryByTestId('applicants-sheet')).toBeNull();
    view.rerender(<MyJobsScreen setActiveScreen={jest.fn()} initialTab="requests" isActive />);
    expect(await screen.findByTestId('applicants-sheet')).toBeTruthy();
  });
});

describe('#1171: offers taken back', () => {
  const back = { bountyId: 'b-fence', title: 'Paint the fence', withdrawnAt: now };
  const openOffers = async () => {
    fireEvent.press(await screen.findByTestId('other-jobs-bar'));
    const row = screen.queryByTestId('switcher-your-offers');
    if (row) fireEvent.press(row);
  };

  it('lists one with its day, and opens the job', async () => {
    mockWithdrawnOffers.mockResolvedValue([back]);
    await renderMyJobs();
    await openOffers();
    const row = await screen.findByTestId('withdrawn-offer-b-fence');
    expect(within(row).getByText('Paint the fence')).toBeTruthy();
    expect(within(row).getByText('You took this offer back · today')).toBeTruthy();
    fireEvent.press(row);
    expect(mockPush).toHaveBeenCalledWith({ pathname: '/bounty/[id]/public', params: { id: 'b-fence' } });
  });

  it('is reachable when it is all there is, and says nothing is waiting', async () => {
    mockGetByUserId.mockResolvedValue([]);
    mockWithdrawnOffers.mockResolvedValue([back]);
    await renderMyJobs();
    await screen.findByTestId('other-jobs-bar');
    expect(screen.queryByText(/waiting/i)).toBeNull();
    await openOffers();
    expect(await screen.findByTestId('withdrawn-offer-b-fence')).toBeTruthy();
    expect(screen.queryByText("You haven't offered to do any jobs yet.")).toBeNull();
  });

  it('is not listed twice after offering again', async () => {
    mockHunterRequests.mockResolvedValue([
      { id: 'r1', bounty_id: 'b-fence', hunter_id: 'me', status: 'pending', created_at: now, bounty: { ...LEAVES, id: 'b-fence', title: 'Paint the fence', poster_id: 'p2' } },
    ]);
    mockWithdrawnOffers.mockResolvedValue([back]);
    await renderMyJobs();
    await openOffers();
    expect(await screen.findByTestId('offer-row-b-fence')).toBeTruthy();
    expect(screen.queryByTestId('withdrawn-offer-b-fence')).toBeNull();
  });

  it('leaves the rest of the page alone when it cannot be read', async () => {
    mockWithdrawnOffers.mockResolvedValue(null);
    await renderMyJobs();
    expect(await screen.findByTestId('featured-job-card')).toBeTruthy();
    expect(screen.queryByText("We couldn't load your jobs.")).toBeNull();
  });
});
