import {
  holdOrder,
  isOlderVersion,
  toLiveBounty,
  withLiveChange,
  withLiveDetails,
  type LiveBounty,
} from '../../lib/utils/live-bounty';

const at = (s: number) => `2026-12-15T18:00:0${s}.123456+00:00`;
const row = (over: Partial<LiveBounty> = {}): LiveBounty =>
  ({
    id: 'b1',
    title: 'Mow the lawn',
    description: 'Front and back, about an hour',
    amount: 40,
    is_for_honor: false,
    work_type: 'in_person',
    location: 'Baltimore, MD',
    schedule_type: 'flexible',
    updated_at: at(1),
    username: 'dana',
    distance_miles: 2,
    ...over,
  }) as LiveBounty;
const miles = (b: LiveBounty) => b.distance_miles ?? null;

it('turns a Realtime record into the shape a read returns', () => {
  const photos = [{ id: 'a1', remoteUri: 'https://cdn.example/x.jpg', mimeType: 'image/jpeg' }];
  const live = toLiveBounty({
    ...row({ username: '@user_unknown' }),
    attachments_json: photos,
    geom: 'x',
    search_tsv: 'y',
    user_id: undefined,
    poster_id: 'p1',
  } as never);
  expect(live.attachments_json).toBe(JSON.stringify(photos));
  expect(live).not.toHaveProperty('geom');
  expect(live).not.toHaveProperty('search_tsv');
  expect(live.username).toBeUndefined();
  expect(live.user_id).toBe('p1');
});

it('does not invent fields the record left out', () => {
  expect(toLiveBounty({ id: 'b1', title: 'x' } as never)).not.toHaveProperty('attachments_json');
  expect(toLiveBounty({ id: 'b1', title: 'x' } as never)).not.toHaveProperty('description');
});

it('only a known earlier version is older', () => {
  expect(isOlderVersion({ updated_at: at(1) }, { updated_at: at(2) })).toBe(true);
  expect(isOlderVersion({ updated_at: at(2) }, { updated_at: at(2) })).toBe(false);
  expect(isOlderVersion({}, { updated_at: at(2) })).toBe(false);
  expect(isOlderVersion({ updated_at: at(1) }, {})).toBe(false);
});

it('an older change never lands, unless the database itself said so', () => {
  const shown = row({ title: 'Newer', updated_at: at(3) });
  const late = row({ title: 'Older', updated_at: at(2) });
  expect(withLiveChange(shown, late, miles)).toBe(shown);
  expect(withLiveChange(shown, late, miles, true).title).toBe('Older');
});

it('remembers the place a card had, from before its first edit', () => {
  const first = withLiveChange(row(), row({ amount: 90, updated_at: at(2) }), miles);
  expect(first).toMatchObject({ amount: 90, held_order: { amount: 40, miles: 2, incomplete: false } });
  const second = withLiveChange(first, row({ amount: 10, updated_at: at(3) }), miles);
  expect(second).toMatchObject({ amount: 10, held_order: { amount: 40 } });
});

it('an edit that cannot move a card leaves it to sort as usual', () => {
  expect(holdOrder(row(), row({ title: 'Other' }), miles)).not.toHaveProperty('held_order');
});

it("brings a screen's own copy up to date without changing its status or owner", () => {
  const own = { ...row(), status: 'in_progress', accepted_by: 'me' } as never;
  const live = { ...row({ description: 'More detail', title: 'New' }), status: 'completed' } as never;
  expect(withLiveDetails(own, live)).toMatchObject({
    title: 'New',
    description: 'More detail',
    status: 'in_progress',
    accepted_by: 'me',
  });
  expect(withLiveDetails(own, { ...row(), id: 'other', title: 'No' } as never)).toBe(own);
  expect(withLiveDetails(null, live)).toBeNull();
});
