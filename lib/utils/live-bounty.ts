/**
 * Rules for laying a change over a bounty that is already on screen. Pure, so
 * they can be tested without a feed. See docs/MOTION_SYSTEM.md, "Live data".
 *
 * What a Realtime record gets wrong if it is spread over a loaded row as is:
 * - `attachments_json` arrives parsed, where a read returns the stored string.
 * - Long text that did not change is left out, and so is anything over 64
 *   bytes when the whole record is too big (`payload.errors` says so).
 * - `username` is a stored copy that is often only '@user_unknown'.
 */
import type { Bounty } from '../services/database.types';
import { getBountyCompleteness } from './bounty-completeness';
import { usableName } from './placeholder-name';

/** Where a card sat before a live edit. See `withLiveChange`. */
export interface HeldOrder {
  incomplete: boolean;
  miles: number | null;
  amount: number;
  honor: boolean;
}

/** A bounty as the board holds it. */
export type LiveBounty = Bounty & {
  /** Client only: sort by this until the next refresh, not by the edited values. */
  held_order?: HeldOrder;
};

/** A Realtime record in the shape the app's own reads return. */
export function toLiveBounty(record: Bounty): LiveBounty {
  const { geom: _geom, search_tsv: _tsv, ...row } = record as LiveBounty & {
    geom?: unknown;
    search_tsv?: unknown;
  };
  const photos: unknown = row.attachments_json;
  if (photos != null && typeof photos !== 'string') row.attachments_json = JSON.stringify(photos);
  return {
    ...row,
    // Without a real name, the card looks the poster up itself.
    username: usableName(record.username) ?? undefined,
    poster_id: record.poster_id ?? (record.user_id as string),
    user_id: record.user_id ?? record.poster_id,
  };
}

/** True when `change` is a version the database has already moved past. */
export function isOlderVersion(
  change: { updated_at?: string | null },
  current: { updated_at?: string | null }
): boolean {
  const a = Date.parse(change.updated_at ?? '');
  const b = Date.parse(current.updated_at ?? '');
  return Number.isFinite(a) && Number.isFinite(b) && a < b;
}

const orderOf = (b: LiveBounty, miles: number | null): HeldOrder => ({
  incomplete: !getBountyCompleteness(b).isComplete,
  miles,
  amount: Number(b.amount || 0),
  honor: Boolean(b.is_for_honor),
});

/**
 * The row with `next` as its content and its old place in the order. Without
 * this an edit moves the card while someone reads it: in the full-page layout
 * the page they are on becomes a different bounty.
 */
export function holdOrder(
  prev: LiveBounty,
  next: LiveBounty,
  milesOf: (b: LiveBounty) => number | null
): LiveBounty {
  if (prev.held_order) return { ...next, held_order: prev.held_order };
  const was = orderOf(prev, milesOf(prev));
  const is = orderOf(next, milesOf(next));
  const moved = (Object.keys(was) as (keyof HeldOrder)[]).some(k => was[k] !== is[k]);
  return moved ? { ...next, held_order: was } : next;
}

/**
 * `change` laid over `loaded`. An older version never wins unless it was just
 * read from the database (`authoritative`). The name stays the loaded one,
 * which came from the poster's profile; the feed re-reads it when it changes.
 */
export function withLiveChange(
  loaded: LiveBounty,
  change: LiveBounty,
  milesOf: (b: LiveBounty) => number | null,
  authoritative = false
): LiveBounty {
  if (!authoritative && isOlderVersion(change, loaded)) return loaded;
  return holdOrder(
    loaded,
    { ...loaded, ...change, username: loaded.username ?? change.username },
    milesOf
  );
}

/** Everything a poster can change after publishing. */
const EDITABLE_FIELDS = [
  'title',
  'description',
  'amount',
  'is_for_honor',
  'category',
  'location',
  'neighborhood',
  'work_type',
  'attachments_json',
  'schedule_type',
  'start_date',
  'end_date',
  'latest_arrival_time',
  'duration_minutes',
  'conditional_end_note',
  'timeline',
  'skills_required',
  'is_time_sensitive',
  'deadline',
  'requirements_payload',
] as const satisfies readonly (keyof Bounty)[];

/** Changes to these are worth marking on a card. */
export const MARKED_FIELDS = EDITABLE_FIELDS.filter(f => f !== 'requirements_payload');

/**
 * For a screen that loads a bounty itself to decide where the viewer belongs:
 * the words and numbers follow the live copy, its own status does not.
 */
export function withLiveDetails<T extends Bounty>(
  own: T | null,
  live: Bounty | null | undefined
): T | null {
  if (!own || !live || String(own.id) !== String(live.id)) return own;
  const next: T = { ...own };
  for (const field of EDITABLE_FIELDS) {
    if (live[field] !== undefined) Object.assign(next, { [field]: live[field] });
  }
  return next;
}
