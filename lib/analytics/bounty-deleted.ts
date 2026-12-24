/**
 * `bounty_deleted`, with enough about the bounty to answer "why" later.
 *
 * On 2026-12-23 a first poster deleted their bounty two minutes after posting
 * and the event said only its id; how old it was and that it was their first
 * had to be pieced together by hand. Ids, counts and a screen name only:
 * never the title, the details or anything about the person.
 */
import { analyticsService } from 'lib/services/analytics-service';
import { supabase } from 'lib/supabase';

/** `publish_rollback` is the app undoing a post whose payment failed, not a poster's choice. */
export type BountyDeleteSource = 'my_jobs' | 'posting_detail' | 'my_postings' | 'publish_rollback' | 'unknown';

/** The event isn't worth holding up for a slow read. */
const READ_TIMEOUT_MS = 3_000;

interface DeletedContext {
  minutes_since_posted: number | null;
  within_60m: boolean | null;
  is_first_bounty: boolean | null;
}

const UNKNOWN: DeletedContext = { minutes_since_posted: null, within_60m: null, is_first_bounty: null };

async function readContext(id: string): Promise<DeletedContext> {
  const deletedAt = Date.now();
  const { data } = await supabase.from('bounties').select('created_at, poster_id').eq('id', id).maybeSingle();
  const row = data as { created_at?: string | null; poster_id?: string | null } | null;
  const postedAt = row?.created_at ? Date.parse(row.created_at) : NaN;
  if (!row || !Number.isFinite(postedAt)) return UNKNOWN;
  // A device clock behind the server's would read as a negative age.
  const minutes = Math.max(0, Math.round((deletedAt - postedAt) / 60_000));
  let isFirst: boolean | null = null;
  if (row.poster_id) {
    const { count, error } = await supabase
      .from('bounties')
      .select('id', { count: 'exact', head: true })
      .eq('poster_id', row.poster_id)
      .lt('created_at', row.created_at as string);
    isFirst = error || typeof count !== 'number' ? null : count === 0;
  }
  return { minutes_since_posted: minutes, within_60m: minutes < 60, is_first_bounty: isFirst };
}

/** Call once the server has confirmed the delete. Never throws. */
export async function trackBountyDeleted(id: string | number, source: BountyDeleteSource = 'unknown'): Promise<void> {
  const bountyId = String(id);
  let context = UNKNOWN;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    context = await Promise.race([
      readContext(bountyId),
      new Promise<DeletedContext>((resolve) => {
        timer = setTimeout(() => resolve(UNKNOWN), READ_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Send the event without them.
  } finally {
    if (timer) clearTimeout(timer);
  }
  try {
    await analyticsService.trackEvent('bounty_deleted', { bountyId, source_screen: source, ...context });
  } catch {
    /* analytics is best-effort */
  }
}
