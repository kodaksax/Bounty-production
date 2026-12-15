import { buildGridRows } from '../../components/bounty-grid-rows';
import type { Bounty } from '../../lib/services/database.types';
import type { BountyCompleteness } from '../../lib/utils/bounty-completeness';

// The featured carousel is the top of the price order. Incompleteness sinks a
// listing within the grid below, but must never cost it a featured slot — that
// used to let a complete $10 bounty outrank an incomplete $500 one, so the
// carousel showed lower prices than the cards underneath it.

const bounty = (id: string, amount: number, extra: Partial<Bounty> = {}): Bounty =>
  ({
    id,
    title: `Bounty ${id}`,
    description: '',
    amount,
    location: '',
    timeline: '',
    skills_required: '',
    poster_id: 'p1',
    user_id: 'p1',
    created_at: '2026-09-24T00:00:00Z',
    status: 'open',
    ...extra,
  }) as unknown as Bounty;

const completeness = (
  entries: Record<string, boolean>
): Map<string, BountyCompleteness> =>
  new Map(
    Object.entries(entries).map(([id, isComplete]) => [
      id,
      { isComplete, missing: [] } as unknown as BountyCompleteness,
    ])
  );

const featuredOf = (rows: ReturnType<typeof buildGridRows>) => {
  const row = rows.find(r => r.type === 'featuredCarousel');
  if (!row || row.type !== 'featuredCarousel') return [];
  return row.items.map(i => String(i.item.id));
};

const gridOf = (rows: ReturnType<typeof buildGridRows>) =>
  rows.flatMap(r =>
    r.type === 'pair' ? [r.left, r.right].filter(Boolean).map(b => String(b!.id)) : []
  );

describe('buildGridRows — featured selection', () => {
  it('features the three highest prices', () => {
    const bounties = [
      bounty('a', 50),
      bounty('b', 500),
      bounty('c', 10),
      bounty('d', 250),
      bounty('e', 100),
    ];
    const rows = buildGridRows(bounties, completeness({}));
    expect(featuredOf(rows)).toEqual(['b', 'd', 'e']);
  });

  it('keeps a high-priced incomplete listing in the carousel', () => {
    const bounties = [bounty('cheap', 10), bounty('rich', 500)];
    const rows = buildGridRows(
      bounties,
      completeness({ cheap: true, rich: false })
    );
    expect(featuredOf(rows)[0]).toBe('rich');
  });

  it('still sinks incomplete listings below complete ones in the grid', () => {
    const bounties = [
      bounty('f1', 900),
      bounty('f2', 800),
      bounty('f3', 700),
      bounty('incomplete', 600),
      bounty('complete', 100),
    ];
    const rows = buildGridRows(
      bounties,
      completeness({ incomplete: false, complete: true })
    );
    expect(featuredOf(rows)).toEqual(['f1', 'f2', 'f3']);
    expect(gridOf(rows)).toEqual(['complete', 'incomplete']);
  });

  it('ranks for-honor bounties last, never featured over a paid one', () => {
    const bounties = [
      bounty('honor', 0, { is_for_honor: true }),
      bounty('paid', 5),
    ];
    const rows = buildGridRows(bounties, completeness({}));
    expect(featuredOf(rows)).toEqual(['paid', 'honor']);
  });
});

describe('buildGridRows live pins', () => {
  const gridOrder = (rows: ReturnType<typeof buildGridRows>) =>
    rows.flatMap(r =>
      r.type === 'pair' ? [String(r.left.id), ...(r.right ? [String(r.right.id)] : [])] : []
    );

  it('puts just-posted bounties first under the carousel, newest first, even when incomplete', () => {
    const list = [
      bounty('a', 500),
      bounty('b', 400),
      bounty('c', 300),
      bounty('d', 200),
      bounty('e', 100),
      bounty('dog', 20),
      bounty('newer', 10),
    ];
    const rows = buildGridRows(list, completeness({ dog: false, newer: false }), ['newer', 'dog']);

    expect(featuredOf(rows)).toEqual(['a', 'b', 'c']);
    expect(gridOrder(rows)).toEqual(['newer', 'dog', 'd', 'e']);
  });

  it('leaves a pinned bounty in the carousel when its price already earns a slot', () => {
    const list = [bounty('a', 500), bounty('b', 400), bounty('c', 300), bounty('new', 900)];
    const rows = buildGridRows(list, completeness({}), ['new']);

    expect(featuredOf(rows)).toEqual(['new', 'a', 'b']);
    expect(gridOrder(rows)).toEqual(['c']);
  });

  it('a new pin leaves every row under the live ones exactly as it was', () => {
    const list = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id, i) => bounty(id, 900 - i * 100));
    const live = ['n1', 'n2', 'n3'].map(id => bounty(id, 5));
    const shape = (pins: string[]) =>
      buildGridRows([...list, ...live.filter(b => pins.includes(String(b.id)))], completeness({}), pins)
        .flatMap(r => (r.type === 'pair' ? [[r.key, r.left.id, r.right?.id ?? null]] : []));

    const before = shape([]);
    expect(shape(['n1'])).toEqual([['live-1', 'n1', null], ...before]);
    expect(shape(['n2', 'n1'])).toEqual([['live-1', 'n2', 'n1'], ...before]);
    expect(shape(['n3', 'n2', 'n1'])).toEqual([
      ['live-2', 'n3', null],
      ['live-1', 'n2', 'n1'],
      ...before,
    ]);
  });
});

describe('buildGridRows — an edited card', () => {
  const held = { incomplete: false, miles: null, amount: 20, honor: false };
  const board = [
    bounty('a', 100),
    bounty('b', 90),
    bounty('c', 80),
    bounty('d', 70),
    bounty('edited', 500, { held_order: held } as never),
    bounty('e', 10),
  ];

  it('keeps its slot until the next refresh', () => {
    const rows = buildGridRows(board, completeness({}));
    expect(featuredOf(rows)).toEqual(['a', 'b', 'c']);
    expect(gridOf(rows)).toEqual(['d', 'edited', 'e']);
  });

  it('moves at once when the hunter sorts by highest pay', () => {
    const rows = buildGridRows(board, completeness({}), [], true);
    expect(featuredOf(rows)).toEqual(['edited', 'a', 'b']);
  });
});
