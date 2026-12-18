/**
 * The saved applications behind the in-app alerts: who is waiting for an
 * answer on the viewer's open bounties, and whether the viewer was just
 * chosen. Reads `bounty_requests` itself, under the viewer's own RLS, so
 * nothing is ever announced that isn't in the database.
 */
import type { ChosenApplication, PendingApplication } from '../applications/application-alerts';
import { supabase } from '../supabase';

/** More than anyone has waiting; keeps the `in` filter's URL short. */
const MAX_PENDING = 100;
/** Being chosen longer ago than this is no longer news. */
const CHOSEN_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ApplicationSnapshot {
  pending: PendingApplication[];
  chosen: ChosenApplication[];
}

/** Throws when a read fails, so the caller keeps what it had. */
export async function fetchApplicationSnapshot(userId: string): Promise<ApplicationSnapshot> {
  const since = new Date(Date.now() - CHOSEN_WINDOW_MS).toISOString();
  const [posted, accepted] = await Promise.all([
    supabase
      .from('bounty_requests')
      .select('id, bounty_id, hunter_id, created_at, poster_interacted_at')
      .eq('poster_id', userId)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .limit(MAX_PENDING),
    supabase
      .from('bounty_requests')
      .select('id, bounty_id, poster_id, accepted_at')
      .eq('hunter_id', userId)
      .eq('status', 'accepted')
      .gte('accepted_at', since)
      .order('accepted_at', { ascending: false })
      .limit(5),
  ]);
  if (posted.error) throw posted.error;
  if (accepted.error) throw accepted.error;
  const postedRows = (posted.data ?? []) as any[];
  const acceptedRows = (accepted.data ?? []) as any[];

  const bountyIds = [...new Set([...postedRows, ...acceptedRows].map(r => String(r.bounty_id)))];
  const bounties = new Map<string, { title: string | null; status: string }>();
  if (bountyIds.length > 0) {
    const { data, error } = await supabase
      .from('bounties')
      .select('id, title, status')
      .in('id', bountyIds);
    if (error) throw error;
    for (const b of (data ?? []) as any[]) {
      bounties.set(String(b.id), { title: b.title?.trim() || null, status: String(b.status) });
    }
  }

  return {
    // The same rule as My Jobs: only an open bounty takes applications.
    pending: postedRows
      .filter(r => bounties.get(String(r.bounty_id))?.status === 'open')
      .map(r => ({
        id: String(r.id),
        bountyId: String(r.bounty_id),
        bountyTitle: bounties.get(String(r.bounty_id))?.title ?? null,
        hunterId: r.hunter_id ? String(r.hunter_id) : null,
        createdAt: String(r.created_at),
        answered: !!r.poster_interacted_at,
      })),
    chosen: acceptedRows
      .filter(r => bounties.get(String(r.bounty_id))?.status === 'in_progress')
      .map(r => ({
        id: String(r.id),
        bountyId: String(r.bounty_id),
        bountyTitle: bounties.get(String(r.bounty_id))?.title ?? null,
        posterId: r.poster_id ? String(r.poster_id) : null,
      })),
  };
}
