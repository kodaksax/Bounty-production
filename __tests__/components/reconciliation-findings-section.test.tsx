// FIN-09: the reconciliation findings section and its client.
//
// The SQL (auto-resolve on settle, listing category, ack vs resolve, admin
// gating) is tested against staging; see the PR. This covers the screen rules:
// GREEN over 0 items is "Not checked", listing problems are their own list,
// Acknowledge keeps a finding open (it calls the ack RPC, not resolve), and a
// list that can't be read says "Couldn't check", never "nothing".
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const rpc = jest.fn();
jest.mock('../../lib/supabase', () => ({
  supabase: { rpc: (...args: unknown[]) => rpc(...args) },
  isSupabaseConfigured: true,
}));

import { ReconciliationFindingsSection } from '../../components/admin/ReconciliationFindingsSection';
import { describeReport, mapStatus } from '../../lib/admin/reconciliationFindingsClient';

const finding = (over: Record<string, unknown>) => ({
  id: 'f1',
  finding_type: 'stuck_pending_withdrawal',
  category: 'money',
  severity: 'critical',
  user_id: null,
  details: { transaction_id: '11111111-2222-3333-4444-555555555555' },
  run_at: '2026-12-01T00:00:00Z',
  first_seen_at: '2026-12-01T00:00:00Z',
  last_seen_at: '2026-12-02T00:00:00Z',
  occurrence_count: 3,
  acknowledged_at: null,
  resolved_at: null,
  ...over,
});

const status = (report: Record<string, unknown> | null) => ({
  last_report: report,
  counts: { money_open: 1, money_critical: 1, listing_open: 1 },
});

function routeRpc(overrides: Record<string, { data?: unknown; error?: { message: string } }> = {}) {
  rpc.mockImplementation((name: string, args?: Record<string, unknown>) => {
    if (overrides[name]) return Promise.resolve({ data: null, error: null, ...overrides[name] });
    if (name === 'admin_reconciliation_status') {
      return Promise.resolve({
        data: status({ run_at: '2026-12-08T04:00:00Z', health: 'GREEN', compared_items: 0, minutes_since: 3, stale: false, not_checked: true }),
        error: null,
      });
    }
    if (name === 'admin_list_reconciliation_findings') {
      if (args?.p_state === 'resolved') return Promise.resolve({ data: [], error: null });
      if (args?.p_category === 'listing') {
        return Promise.resolve({
          data: [finding({ id: 'l1', finding_type: 'bounty_location_not_geocoded', category: 'listing', severity: 'warning', details: { bountyId: 'b1' } })],
          error: null,
        });
      }
      return Promise.resolve({ data: [finding({})], error: null });
    }
    if (name === 'admin_ack_reconciliation_finding') {
      return Promise.resolve({ data: finding({ acknowledged_at: '2026-12-08T05:00:00Z' }), error: null });
    }
    return Promise.resolve({ data: null, error: { message: `unexpected ${name}` } });
  });
}

beforeEach(() => rpc.mockReset());

describe('describeReport', () => {
  const base = { runAt: '2026-12-08T04:00:00Z', health: 'GREEN', comparedItems: 14, accountsChecked: 3, error: null, minutesSince: 2, stale: false, notChecked: false };
  test('GREEN over items is a pass and says how many', () => {
    expect(describeReport(base)).toMatchObject({ label: 'GREEN', tone: 'success' });
    expect(describeReport(base).detail).toContain('compared 14 items');
  });
  test('GREEN over 0 items is "Not checked"', () => {
    expect(describeReport({ ...base, comparedItems: 0, notChecked: true })).toMatchObject({ label: 'Not checked', tone: 'warning' });
  });
  test('a run that did not record its count says so', () => {
    expect(describeReport({ ...base, comparedItems: null }).detail).toContain('items compared not recorded');
  });
  test('late and failed runs are errors; no report is "Never run"', () => {
    expect(describeReport({ ...base, stale: true }).label).toBe('Late');
    expect(describeReport({ ...base, error: 'boom' }).label).toBe('Failed');
    expect(describeReport(null).label).toBe('Never run');
  });
  test('mapStatus reads the RPC shape', () => {
    const s = mapStatus(status({ run_at: 'x', health: 'GREEN', compared_items: 0, not_checked: true }));
    expect(s.lastReport?.notChecked).toBe(true);
    expect(s.lastReport?.comparedItems).toBe(0);
    expect(s.counts.listingOpen).toBe(1);
  });
});

describe('ReconciliationFindingsSection', () => {
  test('shows "Not checked", money and listing as separate lists', async () => {
    routeRpc();
    const screen = render(<ReconciliationFindingsSection reloadKey={0} />);
    await screen.findByText('Not checked');
    expect(screen.getByText(/compared 0 items/)).toBeTruthy();
    expect(screen.getByText('Withdrawal stuck pending')).toBeTruthy();
    expect(screen.getByText('Listing problems (1)')).toBeTruthy();
    expect(screen.getByText('Bounty address has no map point')).toBeTruthy();
    expect(screen.getByText('Money: needs someone (1)')).toBeTruthy();
  });

  test('Acknowledge calls the ack RPC, not resolve', async () => {
    routeRpc();
    const screen = render(<ReconciliationFindingsSection reloadKey={0} />);
    await screen.findByText('Withdrawal stuck pending');
    fireEvent.press(screen.getByLabelText('Acknowledge Withdrawal stuck pending; it stays open'));
    await waitFor(() =>
      expect(rpc).toHaveBeenCalledWith('admin_ack_reconciliation_finding', { p_id: 'f1', p_note: null })
    );
    expect(rpc.mock.calls.some(([name]) => name === 'admin_resolve_reconciliation_finding')).toBe(false);
  });

  test('a list that cannot be read says "Couldn\'t check", not "nothing"', async () => {
    routeRpc({ admin_list_reconciliation_findings: { error: { message: 'permission denied' } } });
    const screen = render(<ReconciliationFindingsSection reloadKey={0} />);
    await screen.findByText(/Couldn't check money findings/);
    expect(screen.queryByText('Nothing waiting for someone.')).toBeNull();
    expect(screen.getByText(/Couldn't check listing problems/)).toBeTruthy();
  });
});
