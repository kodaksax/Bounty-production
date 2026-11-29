/**
 * Reads the jobs behind a pair's job threads (title, status, who was chosen),
 * for the rules in lib/messaging/pair-job-threads.ts. Throws on a failed read
 * rather than returning an empty list, so no caller mistakes "couldn't read"
 * for "no live jobs".
 */
import { supabase } from '../supabase';
import type { PairJob } from '../messaging/pair-job-threads';

export async function fetchPairJobs(bountyIds: readonly string[]): Promise<PairJob[]> {
  const ids = Array.from(new Set(bountyIds.map(String).filter(Boolean)));
  if (ids.length === 0) return [];
  const { data, error } = await supabase
    .from('bounties')
    .select('id, title, status, accepted_by, poster_id, user_id, created_at')
    .in('id', ids);
  if (error) throw error;
  return ((data ?? []) as Record<string, unknown>[]).map((row) => ({
    bountyId: String(row.id),
    title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : null,
    status: row.status != null ? String(row.status) : null,
    acceptedBy: row.accepted_by != null ? String(row.accepted_by) : null,
    posterId: row.poster_id != null ? String(row.poster_id) : row.user_id != null ? String(row.user_id) : null,
    createdAt: row.created_at != null ? String(row.created_at) : null,
  }));
}
