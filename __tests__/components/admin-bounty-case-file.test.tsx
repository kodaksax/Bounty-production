/**
 * The admin bounty case file (OPS-09, OPS-04, OPS-13): the header names the
 * stage and who it waits on, the Offers tab marks never-opened offers, the
 * Messages tab shows counts with no text and a disabled "Read thread", and a
 * hard-deleted job opens read-only instead of "not found".
 */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockFetchBounty = jest.fn();
const mockFetchDetail = jest.fn();
const mockFetchCase = jest.fn();
const mockFetchComms = jest.fn();
const mockFetchTimeline = jest.fn();
let mockParams: Record<string, string> = { id: 'bounty-1' };

jest.mock('expo-router', () => {
  const { useEffect } = jest.requireActual('react');
  return {
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn(), setParams: jest.fn() }),
    useLocalSearchParams: () => mockParams,
    useFocusEffect: (cb: () => void) => {
      useEffect(() => cb(), [cb]);
    },
    Redirect: () => null,
  };
});
jest.mock('../../hooks/use-app-theme', () => ({ useAppTheme: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/supabase', () => ({ supabase: {}, isSupabaseConfigured: true }));
jest.mock('../../components/admin/AdminHeader', () => ({ AdminHeader: () => null }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../components/admin/AdminStatusBadge', () => ({ AdminStatusBadge: () => null }));
jest.mock('../../components/admin/AdminAttachmentGallery', () => ({ AdminAttachmentGallery: () => null }));
jest.mock('../../components/admin/AdminEventRow', () => ({ AdminEventRow: () => null }));
jest.mock('../../lib/admin/adminDataClient', () => ({
  AdminModerationError: class AdminModerationError extends Error {},
  adminDataClient: {
    fetchAdminBountyById: (...a: unknown[]) => mockFetchBounty(...a),
    fetchBountyRelations: jest.fn(),
  },
}));
jest.mock('../../lib/admin/commandCenterClient', () => ({
  ...jest.requireActual('../../lib/admin/commandCenterClient'),
  commandCenterClient: {
    fetchBountyDetail: (...a: unknown[]) => mockFetchDetail(...a),
    fetchBountyTimeline: (...a: unknown[]) => mockFetchTimeline(...a),
  },
}));
jest.mock('../../lib/admin/bountyCaseClient', () => ({
  ...jest.requireActual('../../lib/admin/bountyCaseClient'),
  bountyCaseClient: {
    fetchCase: (...a: unknown[]) => mockFetchCase(...a),
    fetchCommunications: (...a: unknown[]) => mockFetchComms(...a),
  },
}));

import AdminBountyDetailRoute from '../../app/admin/bounty/[id]/index';
import { AdminSheetProvider } from '../../components/admin/ConfirmSheet';
import { mapBountyCase, mapBountyCommunications } from '../../lib/admin/bountyCaseClient';

function Screen() {
  return (
    <AdminSheetProvider>
      <AdminBountyDetailRoute />
    </AdminSheetProvider>
  );
}

const BOUNTY = {
  id: 'bounty-1',
  title: 'Fix a fence',
  status: 'open',
  amount: 40,
  user_id: 'poster-1',
  createdAt: '2026-12-05T00:00:00.000Z',
};

const OFFER = (n: number) => ({
  id: `r${n}`,
  helper_id: `h${n}`,
  helper_name: `helper${n}`,
  id_check: { stripe_identity_status: 'unstarted' },
  distance_mi: 3,
  is_far: false,
  offered_at: '2026-12-07T01:00:00Z',
  poster_interacted_at: null,
  status: 'pending',
  expires_at: '2026-12-10T01:00:00Z',
  outcome: 'past_expiry_still_open',
});

const CASE = mapBountyCase({
  found: true,
  deleted: false,
  bounty: { id: 'bounty-1', title: 'Fix a fence', status: 'open', amount: 40, poster_id: 'poster-1' },
  class: 'external',
  payment_type: 'pays_at_hire',
  stage: { key: 'choosing', waiting_on: 'poster', since: '2026-12-07T01:00:00Z', hours: 100 },
  people: { poster: { id: 'poster-1', username: 'pat' }, helper: null },
  money: { financial_status: 'unfunded', escrow: 0, released: 0, refunded: 0, fee: 0, held: 0, v2_payments: null },
  offers: [OFFER(1), OFFER(2), OFFER(3)],
  offer_policy: { expiry_hours: 72, interacted_expiry_hours: 168 },
  work: [],
  cancellations: [],
  disputes: [{ id: 7, status: 'resolved_poster_wins', opened_by: 'poster' }, { id: 9, status: 'open', opened_by: 'helper' }],
  open_dispute_id: 9,
  review_items: [{ id: 'q1', kind: 'submission', reason_code: 'review_overdue', status: 'open', opened_at: '2026-12-01T00:00:00Z', due_at: null }],
  integrity: [{ code: 'several_accepted_offers', note: 'More than one offer is marked accepted.' }],
});

describe('Admin bounty case file', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockParams = { id: 'bounty-1' };
    mockFetchBounty.mockResolvedValue(BOUNTY);
    mockFetchDetail.mockResolvedValue({ financial: null, poster: { id: 'poster-1', username: 'pat' } });
    mockFetchCase.mockResolvedValue(CASE);
    mockFetchTimeline.mockResolvedValue([]);
  });

  it('heads the page with the stage and who it waits on', async () => {
    const screen = render(<Screen />);
    await waitFor(() => expect(screen.getByText('Choosing a helper')).toBeTruthy());
    expect(screen.getByText(/Waiting on the poster/)).toBeTruthy();
    expect(screen.getByText('PAYS AT HIRE')).toBeTruthy();
  });

  it('shows contradictions as a note, the open dispute, and a review item without a due date', async () => {
    const screen = render(<Screen />);
    await waitFor(() => expect(screen.getByText('Data integrity')).toBeTruthy());
    expect(screen.getByText(/More than one offer is marked accepted/)).toBeTruthy();
    expect(screen.getByText('Open dispute')).toBeTruthy();
    expect(screen.getByText('#9 is open')).toBeTruthy();
    expect(screen.getByText(/no due date set/)).toBeTruthy();
  });

  it('marks three never-opened offers on the Offers tab', async () => {
    mockParams = { id: 'bounty-1', tab: 'offers' };
    const screen = render(<Screen />);
    await waitFor(() => expect(screen.getAllByText('NEVER OPENED')).toHaveLength(3));
    expect(screen.getByText(/3 offers · 3 never opened/)).toBeTruthy();
    expect(screen.getAllByText('PAST ITS EXPIRY, STILL OPEN')).toHaveLength(3);
  });

  it('Messages: counts and delivery, a disabled Read thread with its reason, no text', async () => {
    mockFetchComms.mockResolvedValue(
      mapBountyCommunications({
        chat: { conversations: 1, by_side: { poster: { messages: 2, automated: 0, last_message_at: '2026-12-10T00:00:00Z' } } },
        notifications: [],
        outbox: [{ id: 'o1', type: 'application_expired', recipient_roles: ['helper'], status: 'pending', attempts: 0, created_at: '2026-12-10T00:00:00Z' }],
        reminders: [],
        push_tokens: { poster: 0, helper: null },
        thread_read: { available: false, reason: 'Reading message text needs the break-glass decision (audit decision 8).' },
      })
    );
    mockParams = { id: 'bounty-1', tab: 'messages' };
    const screen = render(<Screen />);
    await waitFor(() => expect(screen.getByText(/2 messages/)).toBeTruthy());
    expect(screen.getByText(/Queued, not sent yet|QUEUED, NOT SENT YET/)).toBeTruthy();
    expect(screen.getByText('No push on any device')).toBeTruthy();
    const read = screen.getByLabelText('Read thread');
    expect(read.props.accessibilityState).toMatchObject({ disabled: true });
    const before = screen.getAllByText(/break-glass decision/).length;
    fireEvent.press(read);
    expect(screen.getAllByText(/break-glass decision/).length).toBe(before + 1);
  });

  it('opens a hard-deleted job read-only instead of "not found"', async () => {
    mockFetchBounty.mockResolvedValue(null);
    mockFetchCase.mockResolvedValue(
      mapBountyCase({
        found: true,
        deleted: true,
        bounty: { id: 'bounty-1', title: 'Gone job', amount: 15, poster_id: 'poster-1', last_status: 'open' },
        deletion: { at: '2026-12-10T00:00:00Z', actor_kind: 'admin', by_poster: false },
        poster: { id: 'poster-1', username: 'pat' },
        event_count: 4,
        offer_count: 2,
      })
    );
    const screen = render(<Screen />);
    await waitFor(() => expect(screen.getByText(/permanently deleted/)).toBeTruthy());
    expect(screen.getByText(/by an admin/)).toBeTruthy();
    expect(screen.getByText('Gone job')).toBeTruthy();
    expect(screen.queryByText('Bounty not found')).toBeNull();
  });

  it('says it could not check the stage when the case read fails', async () => {
    mockFetchCase.mockRejectedValue(new Error('rpc down'));
    const screen = render(<Screen />);
    await waitFor(() => expect(screen.getByText(/Couldn't check the stage/)).toBeTruthy());
    // The record and its actions still render.
    expect(screen.getByText('Status actions')).toBeTruthy();
  });
});
