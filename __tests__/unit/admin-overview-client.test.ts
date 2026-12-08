// admin_overview() / admin_completion_funnel() client.
//
// The SQL is checked against independent service-role SQL by
// scripts/sql/verify-admin-overview.sql on staging. This suite covers the
// client rules: a failed source is null and "couldn't check", never 0; the
// attention band names every source it checked; windows are UTC.

const rpc = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: { rpc: (...args: unknown[]) => rpc(...args) },
  isSupabaseConfigured: true,
}));

import {
  adminOverviewClient,
  buildAttentionBand,
  classSecondary,
  formatUtc,
  formatUtcRange,
  mapFunnel,
  mapOverview,
  metricValue,
  resolveWindow,
  unavailableLabel,
  verifiedCompletionRate,
  type AdminOverview,
} from '../../lib/admin/adminOverviewClient';

const classed = (value: number, internal = 0, unknown = 0) => ({
  value,
  external: value,
  internal,
  unknown,
});

/** Shaped like admin_overview()'s jsonb. */
function rawOverview(overrides: { sources?: Record<string, unknown>; metrics?: Record<string, unknown> } = {}) {
  const ok = { ok: true };
  return {
    generated_at: '2026-12-08T03:00:00Z',
    window: { from: '2026-11-08T00:00:00+00:00', to: '2026-12-08T00:00:00+00:00' },
    class: 'external',
    sources: {
      bounties: ok,
      offers: ok,
      completions: ok,
      people: ok,
      held_money: ok,
      gmv: ok,
      disputes: ok,
      reports: ok,
      moderation_queue: ok,
      moderation_alerts: ok,
      ops_alerts: ok,
      id_reviews: ok,
      support_cases: ok,
      review_queue: ok,
      reconciliation: ok,
      withdrawals: ok,
      suspicious: ok,
      payment_failures: ok,
      payout_failures: ok,
      failed_withdrawals: ok,
      webhooks: ok,
      ...(overrides.sources ?? {}),
    },
    metrics: {
      published: classed(34, 43, 8),
      removed_by_moderation: classed(3),
      verified_completions: classed(4, 5, 2),
      held: { ...classed(71, 231, 51), v1: 21, v2: 50, v3: 0, bounties: 4 },
      open_disputes: { value: 0 },
      pending_reports: { value: 0 },
      moderation_queue: { value: 0 },
      moderation_alerts: { value: 0 },
      ops_alerts: { value: 0 },
      ops_alerts_failing: { value: 0 },
      ops_alerts_cleared: { value: 0 },
      id_reviews: { value: 0 },
      support_cases: { value: 0 },
      review_queue: { value: 0 },
      reconciliation_findings: { value: 0 },
      reconciliation_critical: { value: 0 },
      reconciliation_open_total: { value: 0 },
      listing_findings: { value: 0 },
      pending_withdrawals: { value: 0 },
      payment_failures: { value: 0 },
      payout_failures: { value: 0 },
      failed_withdrawals: { value: 0 },
      webhook_failures: { value: 0 },
      webhook_backlog: { value: 0 },
      ...(overrides.metrics ?? {}),
    },
  };
}

beforeEach(() => rpc.mockReset());

describe('a failed read is never 0', () => {
  test('a metric whose source failed is null and names the source', () => {
    const raw = rawOverview({
      sources: { support_cases: { ok: false, error: 'relation "support_cases" does not exist' } },
    });
    delete (raw.metrics as Record<string, unknown>).support_cases;
    const o = mapOverview(raw);
    expect(metricValue(o, 'support_cases')).toBeNull();
    expect(unavailableLabel(o, 'support_cases')).toBe('support cases');
    // The rest still load.
    expect(metricValue(o, 'published')).toBe(34);
    expect(unavailableLabel(o, 'published')).toBeUndefined();
  });

  test('a metric missing from an ok source is also unavailable, not 0', () => {
    const raw = rawOverview();
    delete (raw.metrics as Record<string, unknown>).ops_alerts;
    const o = mapOverview(raw);
    expect(metricValue(o, 'ops_alerts')).toBeNull();
    expect(unavailableLabel(o, 'ops_alerts')).toBe('ops alerts');
  });

  test('an old server without ops_alerts_failing says it could not check ops alerts', () => {
    const raw = rawOverview();
    delete (raw.metrics as Record<string, unknown>).ops_alerts_failing;
    const band = buildAttentionBand(mapOverview(raw), {});
    expect(band.failed.map((f) => f.label)).toEqual(['ops alerts']);
  });

  test('a source that did not report at all is unavailable', () => {
    const raw = rawOverview();
    delete (raw.sources as Record<string, unknown>).held_money;
    expect(metricValue(mapOverview(raw), 'held')).toBeNull();
  });

  test('no overview yet means no numbers', () => {
    expect(metricValue(null, 'published')).toBeNull();
  });
});

describe('class split', () => {
  test('external is the value; internal is the muted second number', () => {
    const o = mapOverview(rawOverview());
    expect(metricValue(o, 'published')).toBe(34);
    expect(classSecondary(o, 'published')).toBe('internal 43 · deleted accts 8');
  });

  test('deleted accounts are only mentioned when there are some', () => {
    const o = mapOverview(rawOverview({ metrics: { published: classed(5, 2, 0) } }));
    expect(classSecondary(o, 'published')).toBe('internal 2');
  });

  test('queues have no class split', () => {
    expect(classSecondary(mapOverview(rawOverview()), 'open_disputes')).toBeUndefined();
  });

  test('held money keeps its wallet / Stripe parts', () => {
    const o = mapOverview(rawOverview());
    expect(o.metrics.held).toMatchObject({ value: 71, v1: 21, v2: 50, v3: 0 });
  });
});

describe('attention band', () => {
  const routes = { disputes: '/admin/disputes', 'payment-failures': '/admin/command-center' };

  test('empty state lists every source it checked', () => {
    const band = buildAttentionBand(mapOverview(rawOverview()), routes);
    expect(band.items).toHaveLength(0);
    expect(band.failed).toHaveLength(0);
    for (const label of [
      'disputes',
      'ops alerts',
      'ID reviews',
      'support cases',
      'reconciliation findings',
      'Stripe payment failures',
      'payout failures',
      'moderation alerts',
      'the review queue',
    ]) {
      expect(band.checked).toContain(label);
    }
  });

  test('only non-zero sources become items, highest priority first', () => {
    const band = buildAttentionBand(
      mapOverview(
        rawOverview({
          metrics: {
            pending_reports: { value: 2 },
            open_disputes: { value: 1 },
            payment_failures: { value: 14 },
          },
        })
      ),
      routes
    );
    expect(band.items.map((i) => [i.id, i.count])).toEqual([
      ['disputes', 1],
      ['payment-failures', 14],
      ['reports', 2],
    ]);
    expect(band.items[0].route).toBe('/admin/disputes');
    expect(band.items.find((i) => i.id === 'payment-failures')?.windowed).toBe(true);
    expect(band.items.find((i) => i.id === 'disputes')?.windowed).toBe(false);
  });

  test('a broken source is reported once as "couldn\'t check", not as all clear', () => {
    const raw = rawOverview({ sources: { reconciliation: { ok: false, error: 'boom' } } });
    delete (raw.metrics as Record<string, unknown>).reconciliation_findings;
    delete (raw.metrics as Record<string, unknown>).reconciliation_critical;
    const band = buildAttentionBand(mapOverview(raw), routes);
    expect(band.failed).toEqual([{ source: 'reconciliation', label: 'reconciliation findings', error: 'boom' }]);
    expect(band.items).toHaveLength(0);
  });

  test('when the whole overview is missing, every source is unchecked', () => {
    const band = buildAttentionBand(null, routes);
    expect(band.items).toHaveLength(0);
    expect(band.failed.length).toBe(band.checked.length);
  });
});

describe('UTC windows', () => {
  const now = new Date('2026-12-08T03:12:45Z');

  test('"today" starts at 00:00 UTC, not device midnight', () => {
    const w = resolveWindow('today', now);
    expect(w.from.toISOString()).toBe('2026-12-08T00:00:00.000Z');
    expect(w.to.toISOString()).toBe('2026-12-08T03:12:45.000Z');
  });

  test('rolling windows and year to date', () => {
    expect(resolveWindow('7d', now).from.toISOString()).toBe('2026-12-01T03:12:45.000Z');
    expect(resolveWindow('30d', now).from.toISOString()).toBe('2026-11-08T03:12:45.000Z');
    expect(resolveWindow('ytd', now).from.toISOString()).toBe('2026-01-01T00:00:00.000Z');
  });

  test('windows print as a UTC range', () => {
    expect(formatUtc('2026-12-08T03:12:45Z')).toBe('8 Dec 03:12 UTC');
    expect(formatUtcRange('2026-11-08T00:00:00+00:00', '2026-12-08T03:12:45Z')).toBe(
      '8 Nov 00:00 – 8 Dec 03:12 UTC'
    );
    expect(formatUtc('not a date')).toBe('—');
  });
});

describe('funnel', () => {
  test('maps every stage and computes verified completion over legit', () => {
    // The audit's 2026 external cohort.
    const f = mapFunnel({
      window: { from: '2026-01-01T00:00:00Z', to: '2027-01-01T00:00:00Z' },
      class: 'external',
      stages: {
        published: classed(67),
        removed: classed(29),
        legit: classed(38),
        got_offer: classed(35),
        hired: classed(6),
        submitted: classed(4),
        approved: classed(4),
        paid: classed(4),
      },
    });
    expect(f.stages.removed.value).toBe(29);
    expect(verifiedCompletionRate(f)).toBeCloseTo(4 / 38);
  });

  test('no legit bounties is no rate, not 0%', () => {
    expect(verifiedCompletionRate(mapFunnel({ stages: {} }))).toBeNull();
  });
});

describe('RPC wiring', () => {
  const from = new Date('2026-11-08T00:00:00Z');
  const to = new Date('2026-12-08T00:00:00Z');

  test('admin_overview gets an ISO window and defaults to external', async () => {
    rpc.mockResolvedValue({ data: rawOverview(), error: null });
    const o: AdminOverview = await adminOverviewClient.fetchOverview({ from, to });
    expect(rpc).toHaveBeenCalledWith('admin_overview', {
      p_from: '2026-11-08T00:00:00.000Z',
      p_to: '2026-12-08T00:00:00.000Z',
      p_class: 'external',
    });
    expect(o.window.from).toBe('2026-11-08T00:00:00+00:00');
  });

  test('admin_completion_funnel gets the same window', async () => {
    rpc.mockResolvedValue({ data: { stages: {} }, error: null });
    await adminOverviewClient.fetchFunnel({ from, to, cls: 'internal' });
    expect(rpc).toHaveBeenCalledWith('admin_completion_funnel', {
      p_from: '2026-11-08T00:00:00.000Z',
      p_to: '2026-12-08T00:00:00.000Z',
      p_class: 'internal',
    });
  });

  test('a non-admin error surfaces instead of an empty dashboard', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'admin role required' } });
    await expect(adminOverviewClient.fetchOverview({ from, to })).rejects.toThrow('admin role required');
    await expect(adminOverviewClient.fetchFunnel({ from, to })).rejects.toThrow('admin role required');
  });
});
