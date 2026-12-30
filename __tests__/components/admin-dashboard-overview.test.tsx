/**
 * The Dashboard renders admin_overview(): a source that fails shows
 * "Couldn't check <source>" while the rest still load, internal accounts are
 * a muted second number, and the all-clear names every source it checked
 * (Admin Operations Audit 2026-12-01: UX-06, DATA-03).
 */
import { render, waitFor } from '@testing-library/react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockFetchOverview = jest.fn();
const mockFetchFunnel = jest.fn();

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useFocusEffect: jest.fn(),
}));
// react-native-svg's touchable mixin doesn't load under the RN jest preset.
jest.mock('react-native-svg', () => ({ __esModule: true, default: () => null, Circle: () => null }));
jest.mock('../../hooks/use-app-theme', () => ({ useAppTheme: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/supabase', () => ({ supabase: {}, isSupabaseConfigured: true }));
jest.mock('../../components/admin/AdminHeader', () => ({ AdminHeader: () => null }));
jest.mock('../../lib/admin/adminPreferences', () => ({
  useAdminPreferences: () => ({ preferences: { autoRefreshSeconds: 0 } }),
}));
jest.mock('../../lib/admin/adminOverviewClient', () => ({
  ...jest.requireActual('../../lib/admin/adminOverviewClient'),
  adminOverviewClient: {
    fetchOverview: (...a: unknown[]) => mockFetchOverview(...a),
    fetchFunnel: (...a: unknown[]) => mockFetchFunnel(...a),
  },
}));

import AdminDashboard from '../../app/admin/index';
import { mapFunnel, mapOverview } from '../../lib/admin/adminOverviewClient';

const SOURCES = [
  'bounties', 'offers', 'completions', 'people', 'held_money', 'gmv', 'disputes', 'reports',
  'moderation_queue', 'moderation_alerts', 'ops_alerts', 'id_reviews', 'support_cases',
  'review_queue', 'reconciliation', 'withdrawals', 'suspicious', 'payment_failures',
  'payout_failures', 'failed_withdrawals', 'webhooks',
];
const classed = (value: number, internal = 0) => ({ value, external: value, internal, unknown: 0 });

function overview(broken: string[] = []) {
  const sources: Record<string, unknown> = {};
  for (const s of SOURCES) {
    sources[s] = broken.includes(s) ? { ok: false, error: 'relation does not exist' } : { ok: true };
  }
  const metrics: Record<string, unknown> = {
    published: classed(11, 43),
    removed_by_moderation: classed(3),
    open_now: classed(4, 50),
    in_progress_now: classed(1, 52),
    offers: classed(20, 57),
    offers_waiting: classed(0, 10),
    offers_unopened_24h: classed(0, 10),
    hires: classed(1, 22),
    verified_completions: classed(1, 5),
    completed_not_verified: classed(0, 17),
    held: { ...classed(35, 231), v1: 0, v2: 35, v3: 0, bounties: 1 },
  };
  for (const m of [
    'open_disputes', 'pending_reports', 'moderation_queue', 'moderation_alerts', 'ops_alerts',
    'ops_alerts_failing', 'ops_alerts_cleared', 'id_reviews', 'review_queue', 'reconciliation_findings', 'reconciliation_critical', 'reconciliation_open_total', 'listing_findings',
    'pending_withdrawals', 'payment_failures', 'payout_failures', 'failed_withdrawals',
    'webhook_failures', 'webhook_backlog', 'suspicious_listings', 'suspicious_offers',
  ]) {
    metrics[m] = { value: 0 };
  }
  if (!broken.includes('support_cases')) metrics.support_cases = { value: 0 };
  if (broken.includes('bounties')) {
    for (const m of ['published', 'removed_by_moderation', 'open_now', 'in_progress_now']) delete metrics[m];
  }
  return mapOverview({
    window: { from: '2026-11-08T00:00:00Z', to: '2026-12-08T00:00:00Z' },
    class: 'external',
    sources,
    metrics,
  });
}

const funnel = mapFunnel({
  window: { from: '2026-11-08T00:00:00Z', to: '2026-12-08T00:00:00Z' },
  stages: {
    published: classed(11), removed: classed(3), legit: classed(8), got_offer: classed(6),
    hired: classed(1), submitted: classed(1), approved: classed(1), paid: classed(1),
  },
});

beforeEach(() => {
  mockFetchOverview.mockReset();
  mockFetchFunnel.mockReset();
  mockFetchFunnel.mockResolvedValue(funnel);
});

test('all clear names every source it checked', async () => {
  mockFetchOverview.mockResolvedValue(overview());
  const screen = render(<AdminDashboard />);
  const clear = await screen.findByText(/Nothing waiting\. Checked:/);
  const text = String(clear.props.children.join?.('') ?? clear.props.children);
  for (const label of ['ops alerts', 'ID reviews', 'support cases', 'reconciliation findings', 'Stripe payment failures']) {
    expect(text).toContain(label);
  }
});

test('one broken source says "couldn\'t check"; the rest still load', async () => {
  mockFetchOverview.mockResolvedValue(overview(['support_cases', 'bounties']));
  const screen = render(<AdminDashboard />);
  // Attention band: the failed queue is named, not counted as 0.
  await screen.findByText(/Couldn't check support cases/);
  expect(screen.queryByText(/Nothing waiting\. Checked:/)).toBeNull();
  // Tile from the broken bounties source.
  expect(screen.getAllByText("Couldn't check bounties").length).toBeGreaterThan(0);
  // Tiles from healthy sources still show numbers.
  expect(screen.getByText('Offers sent')).toBeTruthy();
  expect(screen.getByText('20')).toBeTruthy();
  expect(screen.getByText('$35.00')).toBeTruthy();
});

test('the band counts failing ops alerts, not cleared ones (OBS-01)', async () => {
  const o = overview();
  o.metrics.ops_alerts = { value: 3 };
  o.metrics.ops_alerts_failing = { value: 1 };
  o.metrics.ops_alerts_cleared = { value: 2 };
  mockFetchOverview.mockResolvedValue(o);
  const screen = render(<AdminDashboard />);
  await screen.findByLabelText('1 failing ops alert');
  expect(screen.queryByLabelText(/3 .*ops alerts/)).toBeNull();
});

test('only cleared ops alerts leave the band clear', async () => {
  const o = overview();
  o.metrics.ops_alerts = { value: 2 };
  o.metrics.ops_alerts_cleared = { value: 2 };
  mockFetchOverview.mockResolvedValue(o);
  const screen = render(<AdminDashboard />);
  await screen.findByText(/Nothing waiting. Checked:/);
});

test('listing problems are their own warning, not money (FIN-09)', async () => {
  const o = overview();
  o.metrics.listing_findings = { value: 2 };
  mockFetchOverview.mockResolvedValue(o);
  const screen = render(<AdminDashboard />);
  await screen.findByLabelText('2 listing problems (no map point or no nearby helpers)');
  expect(screen.queryByLabelText(/money finding/)).toBeNull();
});

test('internal accounts are a muted second number', async () => {
  mockFetchOverview.mockResolvedValue(overview());
  const screen = render(<AdminDashboard />);
  await screen.findByText('Bounties published');
  expect(screen.getByText('internal 43')).toBeTruthy();
  expect(screen.getByText('internal $231.00')).toBeTruthy();
});

test('the funnel shows moderation removals as their own line', async () => {
  mockFetchOverview.mockResolvedValue(overview());
  const screen = render(<AdminDashboard />);
  await screen.findByText('Removed by moderation');
  expect(screen.getByText(/12\.5% of bounties left after moderation reached a verified completion/)).toBeTruthy();
});

test('a failed funnel says so without blanking the tiles', async () => {
  mockFetchOverview.mockResolvedValue(overview());
  mockFetchFunnel.mockRejectedValue(new Error('boom'));
  const screen = render(<AdminDashboard />);
  await screen.findByText(/Couldn't check the completion funnel/);
  await waitFor(() => expect(screen.getByText('Bounties published')).toBeTruthy());
});
