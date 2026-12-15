import { getBountyCategoryDef } from '../lib/constants/bounty-categories'
import type { Bounty } from '../lib/services/database.types'
import type { BountyCompleteness } from '../lib/utils/bounty-completeness'
import type { LiveBounty } from '../lib/utils/live-bounty'

// Ordering for the grid feed. Kept out of bounty-grid-feed.tsx so the rules
// below can be exercised without pulling in the card components (and, through
// them, every native module they render).

// Category is the metadata the poster explicitly chose when creating the
// bounty (see StepTitle.tsx) — never inferred from title/description text.
export function getBountyCategory(bounty: Bounty): string {
  const def = getBountyCategoryDef(bounty.category)
  return def ? def.label : 'Other'
}

export type FeaturedCarouselRow = { type: 'featuredCarousel'; items: Array<{ item: Bounty; categoryKey: string }> }
export type PairRow             = { type: 'pair'; left: Bounty; right: Bounty | null; categoryKey: string; rightCategoryKey: string | null; key: string }
export type GridRow             = FeaturedCarouselRow | PairRow

const FEATURED_COUNT = 3

export function buildGridRows(
  bounties: LiveBounty[],
  completenessById: Map<string, BountyCompleteness>,
  // Just-posted bounties, newest first. They lead the rows under the carousel
  // (unless their price already put them in it), so a new post is seen
  // without scrolling past every higher-paid or complete listing.
  pinnedIds: string[] = [],
  // "Highest pay" is on: the hunter asked for this order, so a live reward
  // change moves the card. Otherwise an edited card keeps its slot until the
  // next refresh (LiveBounty.held_order).
  sortByHighestPay = false
): GridRow[] {
  // Sort globally: highest price first, honor (no price) last
  const paid = (b: LiveBounty) =>
    (!sortByHighestPay && b.held_order) || {
      honor: Boolean(b.is_for_honor),
      amount: Number(b.amount || 0),
    }
  const byPrice = [...bounties].sort((a, b) => {
    const pa = paid(a)
    const pb = paid(b)
    if (pa.honor !== pb.honor) return pa.honor ? 1 : -1
    return pb.amount - pa.amount
  })

  // The carousel is the top of the price order, full stop: the highest-paying
  // open bounties are the ones worth putting in the largest cards, so the
  // completeness demotion below deliberately does not apply here. (It used to,
  // which let a complete $10 listing take a featured slot from an incomplete
  // $500 one — the carousel then showed prices lower than the grid under it.)
  // Incomplete featured cards still carry their "Limited details" badge.
  const featured = byPrice.slice(0, FEATURED_COUNT)
  const featuredIds = new Set(featured.map(b => String(b.id)))

  // Below the carousel, sink incomplete listings (missing scope / location /
  // timing) below complete ones — a barebones "$10, Location TBD" card is not
  // something a hunter can act on. Stable partition, so price order is
  // preserved within each group.
  const isIncomplete = (b: LiveBounty) =>
    b.held_order?.incomplete ?? completenessById.get(String(b.id))?.isComplete === false
  const pinRank = new Map(pinnedIds.map((id, i) => [id, i] as const))
  const remaining = byPrice.filter(b => !featuredIds.has(String(b.id)))
  const pinned = remaining
    .filter(b => pinRank.has(String(b.id)))
    .sort((a, b) => pinRank.get(String(a.id))! - pinRank.get(String(b.id))!)
  const unpinned = remaining.filter(b => !pinRank.has(String(b.id)))
  const rest = [
    ...unpinned.filter(b => !isIncomplete(b)),
    ...unpinned.filter(b => isIncomplete(b)),
  ]

  const rows: GridRow[] = []

  if (featured.length > 0) {
    rows.push({
      type: 'featuredCarousel',
      items: featured.map(b => ({ item: b, categoryKey: getBountyCategory(b) })),
    })
  }

  const pair = (key: string, left: Bounty, right: Bounty | null): PairRow => ({
    type: 'pair',
    key,
    left,
    right,
    categoryKey: getBountyCategory(left),
    rightCategoryKey: right ? getBountyCategory(right) : null,
  })

  // Pinned bounties get rows of their own, filled from the oldest up, so a new
  // one only touches the first of those rows. Sharing rows with the grid below
  // would shift every card on the board by one slot. Until a second one arrives
  // (or the next refresh) the slot to its right is empty.
  const odd = pinned.length % 2
  if (odd) rows.push(pair(`live-${(pinned.length + 1) / 2}`, pinned[0], null))
  for (let i = odd; i < pinned.length; i += 2) {
    rows.push(pair(`live-${(pinned.length - i) / 2}`, pinned[i], pinned[i + 1]))
  }
  for (let i = 0; i < rest.length; i += 2) {
    rows.push(pair(`p-${i / 2}`, rest[i], rest[i + 1] ?? null))
  }

  return rows
}

