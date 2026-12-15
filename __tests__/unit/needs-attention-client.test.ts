// admin_needs_attention() client and migration contract (OPS-01).
//
// The SQL is exercised on staging by scripts/sql/verify-admin-needs-attention-staging.sql.
// This suite covers what the screen relies on: the inbox number is the rows
// shown; a failed source is "Couldn't check", never an all-clear; the empty
// state names every source; money rows open the job only.
import fs from 'fs';
import path from 'path';

const rpc = jest.fn();

jest.mock('../../lib/supabase', () => ({
  supabase: { rpc: (...args: unknown[]) => rpc(...args) },
  isSupabaseConfigured: true,
}));

import {
  couldntCheckText,
  dueText,
  emptyStateText,
  failedSources,
  formatAge,
  groupByUrgency,
  inboxCount,
  mapNeedsAttention,
  matchesFilter,
  needsAttentionClient,
  openRoute,
  parseTodayFilter,
  TODAY_FILTERS,
  type AttentionItem,
} from '../../lib/admin/needsAttentionClient';

const NOW = new Date('2026-12-10T12:00:00Z');

function itemRow(over: Record<string, unknown>) {
  return {
    row_kind: 'item',
    source: 'offers',
    item_key: `${over.bucket ?? 'B2'}:${over.bounty_id ?? 'q'}`,
    bucket: 'B2',
    urgency: 'now',
    bounty_id: 'b-1',
    user_id: null,
    poster_id: 'p-1',
    helper_id: null,
    title: 'Fix a fence',
    cls: 'external',
    waiting_on: 'poster',
    since: '2026-12-08T00:00:00Z',
    age_hours: '60.0',
    due_at: '2026-12-11T00:00:00Z',
    amount: '40.00',
    item_count: 2,
    reason: '2 offers close in 12h',
    suggested_action: 'Get the poster to answer',
    queue: null,
    facts: {},
    snoozed_until: null,
    snooze_note: null,
    ...over,
  };
}

const sourceRow = (source: string, ok = true, error: string | null = null) => ({
  row_kind: 'source',
  source,
  source_ok: ok,
  source_error: error,
});

const ALL_SOURCES = [
  'held_money', 'offers', 'submitted_work', 'hired_jobs', 'cancellations', 'open_listings',
  'payments', 'data_checks', 'moderation', 'reports', 'disputes', 'id_reviews', 'support_cases',
  'earnings_holds', 'snoozes',
];

describe('mapNeedsAttention', () => {
  it('splits item rows from source rows and parses numbers', () => {
    const { items, sources } = mapNeedsAttention([
      itemRow({}),
      sourceRow('offers'),
      sourceRow('reports', false, 'relation "public.reports" does not exist'),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ bucket: 'B2', ageHours: 60, amount: 40, count: 2, waitingOn: 'poster' });
    expect(sources).toEqual([
      { source: 'offers', ok: true, error: null },
      { source: 'reports', ok: false, error: 'relation "public.reports" does not exist' },
    ]);
  });

  it('treats a missing payload as nothing, not as an error', () => {
    expect(mapNeedsAttention(null)).toEqual({ items: [], sources: [] });
  });
});

describe('inbox count', () => {
  const rows = mapNeedsAttention([
    itemRow({ bucket: 'B1', urgency: 'now', bounty_id: 'a' }),
    itemRow({ bucket: 'B2', urgency: 'now', bounty_id: 'b' }),
    itemRow({ bucket: 'B4', urgency: 'today', bounty_id: 'c' }),
    itemRow({ bucket: 'B7', urgency: 'this_week', bounty_id: 'd' }),
    itemRow({ bucket: 'B10', urgency: 'watch', bounty_id: null, queue: 'reports', item_count: 5 }),
    itemRow({ bucket: 'B6', urgency: 'today', bounty_id: 'e', snoozed_until: '2026-12-11T00:00:00Z', snooze_note: 'called' }),
  ]).items;

  it('equals the sum of the rows in the groups shown, and skips snoozed rows', () => {
    const groups = groupByUrgency(rows, NOW);
    const sum = groups.reduce((n, g) => n + g.items.length, 0);
    expect(inboxCount(rows, NOW)).toBe(5);
    expect(sum).toBe(inboxCount(rows, NOW));
    expect(groups.map((g) => g.title)).toEqual(['Now', 'Today', 'This week', 'Watch']);
  });

  it('counts an expired snooze as waiting again', () => {
    const later = new Date('2026-12-11T00:00:01Z');
    expect(inboxCount(rows, later)).toBe(6);
  });

  it('holds for every filter', () => {
    for (const f of TODAY_FILTERS) {
      const visible = rows.filter((i) => matchesFilter(i, f));
      const sum = groupByUrgency(visible, NOW).reduce((n, g) => n + g.items.length, 0);
      expect(sum).toBe(inboxCount(visible, NOW));
    }
  });
});

describe('filters (Liquidity Board and Review Queue folded into Today)', () => {
  const make = (bucket: string, queue: string | null = null) =>
    mapNeedsAttention([itemRow({ bucket, queue })]).items[0] as AttentionItem;

  it('liquidity = offers closing, stale listings, no offers', () => {
    expect(['B2', 'B6', 'B7'].every((b) => matchesFilter(make(b), 'liquidity'))).toBe(true);
    expect(matchesFilter(make('B4'), 'liquidity')).toBe(false);
  });

  it('review = overdue work, disputes and held helper payments', () => {
    expect(matchesFilter(make('B3'), 'review')).toBe(true);
    expect(matchesFilter(make('B10', 'disputes'), 'review')).toBe(true);
    expect(matchesFilter(make('B10', 'earnings_holds'), 'review')).toBe(true);
    expect(matchesFilter(make('B10', 'reports'), 'review')).toBe(false);
  });

  it('every bucket shows under exactly one filter besides All', () => {
    const cases = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9'].map((b) => make(b))
      .concat(['moderation', 'reports', 'disputes', 'id_reviews', 'support_cases', 'earnings_holds'].map((q) => make('B10', q)));
    for (const item of cases) {
      const hits = TODAY_FILTERS.filter((f) => f !== 'all' && matchesFilter(item, f));
      expect({ key: `${item.bucket}/${item.queue}`, hits: hits.length }).toEqual({ key: `${item.bucket}/${item.queue}`, hits: 1 });
    }
  });

  it('reads old links: ?filter=liquidity / ?filter=review; anything else is All', () => {
    expect(parseTodayFilter('liquidity')).toBe('liquidity');
    expect(parseTodayFilter(['review'])).toBe('review');
    expect(parseTodayFilter('nope')).toBe('all');
    expect(parseTodayFilter(undefined)).toBe('all');
  });
});

describe('failed sources and the empty state', () => {
  it('says "Couldn\'t check <source>" in plain words', () => {
    const { sources } = mapNeedsAttention([sourceRow('submitted_work', false, 'boom'), sourceRow('offers')]);
    expect(failedSources(sources).map(couldntCheckText)).toEqual(["Couldn't check submitted work"]);
  });

  it('lists every source that was checked, and never a failed one', () => {
    const { sources } = mapNeedsAttention(ALL_SOURCES.map((s) => sourceRow(s, s !== 'reports')));
    const text = emptyStateText(sources);
    expect(text.startsWith('Nothing waiting. Checked: ')).toBe(true);
    for (const label of ['held money', 'offers', 'submitted work', 'hired jobs', 'cancellation requests', 'open listings',
      'helper payments', 'record checks', 'the moderation queue', 'disputes', 'ID reviews', 'support cases', 'held helper payments']) {
      expect(text).toContain(label);
    }
    expect(text).not.toContain('reports');
    expect(text).not.toContain('snoozes');
  });

  it('a filter only lists its own sources', () => {
    const { sources } = mapNeedsAttention(ALL_SOURCES.map((s) => sourceRow(s)));
    expect(emptyStateText(sources, ['offers', 'open_listings'])).toBe('Nothing waiting. Checked: offers, open listings.');
  });

  it('with nothing readable it does not claim an all-clear', () => {
    const { sources } = mapNeedsAttention([sourceRow('offers', false, 'x')]);
    expect(emptyStateText(sources)).toBe('Nothing could be checked.');
  });
});

describe('row text', () => {
  it('formats ages', () => {
    expect(formatAge(0.5)).toBe('30m');
    expect(formatAge(60)).toBe('2d 12h');
    expect(formatAge(192)).toBe('8d');
    expect(formatAge(null)).toBe('');
  });

  it('says when offers close, or how late they are', () => {
    const [soon] = mapNeedsAttention([itemRow({ due_at: '2026-12-11T00:00:00Z' })]).items;
    const [late] = mapNeedsAttention([itemRow({ due_at: '2026-12-10T09:00:00Z' })]).items;
    expect(dueText(soon, NOW)).toBe('closes in 12h');
    expect(dueText(late, NOW)).toBe('was due 3h ago');
  });
});

describe('openRoute', () => {
  it('opens the job for a money row (no refund screen)', () => {
    const [b1] = mapNeedsAttention([itemRow({ bucket: 'B1', bounty_id: 'job-1' })]).items;
    expect(openRoute(b1)).toBe('/admin/bounty/job-1');
  });

  it('opens the queue for B10 rows', () => {
    const route = (queue: string) => openRoute(mapNeedsAttention([itemRow({ bucket: 'B10', bounty_id: null, queue })]).items[0]);
    expect(route('moderation')).toBe('/admin/trust-safety?tab=listings');
    expect(route('reports')).toBe('/admin/trust-safety?tab=reports');
    expect(route('disputes')).toBe('/admin/trust-safety?tab=disputes');
    expect(route('id_reviews')).toBe('/admin/trust-safety?tab=id_reviews');
    expect(route('earnings_holds')).toBe('/admin/review-actions');
    expect(route('support_cases')).toBe('/admin/support/inbox');
  });

  it('points the support row at the Support inbox, not the stale "no screen yet" copy', () => {
    const [row] = mapNeedsAttention([
      itemRow({
        bucket: 'B10',
        bounty_id: null,
        queue: 'support_cases',
        suggested_action: 'There is no support case screen yet; open the jobs from Bounties.',
      }),
    ]).items;
    expect(row.suggestedAction).toBe('Open the Support inbox: oldest first, take it, reply or resolve.');
  });
});

describe('needsAttentionClient', () => {
  beforeEach(() => rpc.mockReset());

  it('asks for external accounts by default', async () => {
    rpc.mockResolvedValue({ data: [sourceRow('offers')], error: null });
    await needsAttentionClient.fetch();
    expect(rpc).toHaveBeenCalledWith('admin_needs_attention', { p_class: 'external' });
  });

  it('throws when the whole call fails, so the screen cannot show an all-clear', async () => {
    rpc.mockResolvedValue({ data: null, error: { message: 'admin role required' } });
    await expect(needsAttentionClient.fetch('internal')).rejects.toThrow('admin role required');
  });

  it('snoozes for 24h with a trimmed note and refuses an empty one', async () => {
    rpc.mockResolvedValue({ data: '2026-12-11T12:00:00Z', error: null });
    await needsAttentionClient.snooze('B4:x', '  called the helper ');
    expect(rpc).toHaveBeenCalledWith('admin_snooze_attention_item', { p_item_key: 'B4:x', p_note: 'called the helper', p_hours: 24 });
    await expect(needsAttentionClient.snooze('B4:x', '   ')).rejects.toThrow('Add a note');
  });
});

describe('migration contract', () => {
  const dir = path.join(__dirname, '..', '..', 'supabase', 'migrations');
  const inbox = fs.readFileSync(path.join(dir, '20261210140100_admin_needs_attention.sql'), 'utf8');
  const snooze = fs.readFileSync(path.join(dir, '20261210140000_admin_attention_snoozes.sql'), 'utf8');
  const body = (sql: string) => sql.slice(sql.indexOf('AS $$'), sql.lastIndexOf('$$;'));

  it('both RPCs check the admin role first and pin search_path', () => {
    for (const sql of [inbox, snooze]) {
      expect(body(sql).replace(/--.*$/gm, '')).toMatch(/^AS \$\$\s*DECLARE[\s\S]*?BEGIN\s*PERFORM public\.admin_assert_role\(\);/);
      expect(sql).toMatch(/SECURITY DEFINER\s*\n\s*SET search_path = public, pg_temp/);
    }
  });

  it('gives anon no EXECUTE', () => {
    expect(inbox).toMatch(/REVOKE ALL ON FUNCTION public\.admin_needs_attention\(text\) FROM PUBLIC, anon;/);
    expect(snooze).toMatch(/REVOKE ALL ON FUNCTION public\.admin_snooze_attention_item\(text, text, integer\) FROM PUBLIC, anon;/);
  });

  it('the inbox is read-only', () => {
    expect(body(inbox).replace(/--.*$/gm, '')).not.toMatch(/\b(INSERT|UPDATE|DELETE)\s+(INTO|public\.|FROM)/i);
    expect(inbox).toMatch(/\bSTABLE\b/);
  });

  it('the snooze touches only its own table and the action log', () => {
    const writes = body(snooze).match(/INSERT INTO public\.\w+/g) ?? [];
    expect(new Set(writes)).toEqual(new Set(['INSERT INTO public.admin_attention_snoozes', 'INSERT INTO public.admin_action_log']));
    expect(body(snooze)).not.toMatch(/\bUPDATE\b|\bDELETE\b/);
  });
});

describe('old routes redirect to Today filters', () => {
  const app = path.join(__dirname, '..', '..', 'app', 'admin');
  it.each([
    ['liquidity-board.tsx', "TODAY_FILTERED('liquidity')"],
    ['review-queue.tsx', "TODAY_FILTERED('review')"],
  ])('%s', (file, target) => {
    const src = fs.readFileSync(path.join(app, file), 'utf8');
    expect(src).toContain('<Redirect');
    expect(src).toContain(target);
  });

  it('the review actions keep Contacted, Resolve and Allow cash out', () => {
    const src = fs.readFileSync(path.join(app, 'review-actions.tsx'), 'utf8');
    for (const label of ['"Contacted"', '"Resolve"', '"Allow cash out"']) expect(src).toContain(label);
  });
});
