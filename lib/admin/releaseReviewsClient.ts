// Releases held for a person to decide (release_reviews, migration
// 20261209120000). Reads and rejects go through admin-only RPCs. Approving
// calls the normal release endpoint with the review id, so an approved payment
// takes exactly the path the poster's own approval would have.
import { config } from '../config';
import { FINANCIAL_API_BASE_URL } from '../config/api';
import { supabase } from '../supabase';

export interface RadarSummary {
  worstLevel: string;
  blocked: number;
}

export interface ReleaseReview {
  id: string;
  bountyId: string;
  bountyTitle: string;
  rail: 'v1' | 'v2' | 'v3';
  posterName: string;
  hunterName: string;
  amount: number;
  fundedAt: string | null;
  requestedAt: string;
  reasons: string[];
  radarLevel: string;
  posterRadar: RadarSummary;
  hunterRadar: RadarSummary;
  posterSince: string | null;
  hunterSince: string | null;
  status: 'release_pending' | 'approved' | 'rejected' | 'superseded';
  decisionReason: string | null;
  decidedAt: string | null;
  releasedAt: string | null;
}

export const REASON_LABELS: Record<string, string> = {
  released_soon_after_funding: 'Released soon after funding',
  new_accounts_with_radar_history: 'Both accounts are new and one has Radar history',
  funding_time_unknown: 'Funding time unknown',
  terms_changed_after_approval: 'Amount or helper changed after an approval',
};

function radar(raw: any): RadarSummary {
  return { worstLevel: raw?.worst_level ?? 'unknown', blocked: Number(raw?.blocked ?? 0) };
}

export function toReleaseReview(row: Record<string, any>): ReleaseReview {
  return {
    id: row.id,
    bountyId: row.bounty_id,
    bountyTitle: row.bounty_title ?? 'Deleted bounty',
    rail: row.rail,
    posterName: row.poster_name ? `@${row.poster_name}` : 'Unknown account',
    hunterName: row.hunter_name ? `@${row.hunter_name}` : 'Unknown account',
    amount: Number(row.gross_amount),
    fundedAt: row.funded_at ?? null,
    requestedAt: row.requested_at,
    reasons: row.reasons ?? [],
    radarLevel: row.radar_risk_level ?? 'unknown',
    posterRadar: radar(row.poster_radar),
    hunterRadar: radar(row.hunter_radar),
    posterSince: row.poster_account_created_at ?? null,
    hunterSince: row.hunter_account_created_at ?? null,
    status: row.status,
    decisionReason: row.decision_reason ?? null,
    decidedAt: row.decided_at ?? null,
    releasedAt: row.released_at ?? null,
  };
}

export async function fetchReleaseReviews(): Promise<ReleaseReview[]> {
  const { data, error } = await supabase.rpc('admin_release_reviews');
  if (error) throw new Error(error.message);
  return ((data as Record<string, any>[] | null) ?? []).map(toReleaseReview);
}

export async function rejectReleaseReview(reviewId: string, reason: string): Promise<void> {
  const { error } = await supabase.rpc('admin_reject_release_review', {
    p_review_id: reviewId,
    p_reason: reason,
  });
  if (error) throw new Error(error.message);
}

const APPROVE_TIMEOUT_MS = 30000;

/** Resolves a sentence saying what happened; throws with the server's reason. */
export async function approveRelease(review: ReleaseReview): Promise<string> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new Error('Your session has expired. Sign in again.');

  const route = review.rail === 'v1' ? 'wallet/release' : 'bounty-payments/release';
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), APPROVE_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(`${FINANCIAL_API_BASE_URL}/${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(config.supabase.anonKey ? { apikey: config.supabase.anonKey } : {}),
      },
      body: JSON.stringify({ bountyId: review.bountyId, reviewId: review.id }),
      signal: abort.signal,
    });
  } catch {
    throw new Error("We couldn't confirm the result. Refresh this list before trying again.");
  } finally {
    clearTimeout(timer);
  }

  const body = (await response.json().catch(() => ({}))) as Record<string, any>;
  if (response.ok && body.success === true) return "Added to the helper's balance.";
  if (response.ok || (body.status === 'release_pending' && body.transferId)) {
    return 'Sent to Stripe. The job completes when Stripe confirms the transfer.';
  }
  if (body.code === 'duplicate_transaction' && body.settlementType === 'release') {
    return 'This payment had already been released.';
  }
  throw new Error(
    typeof body.error === 'string' ? body.error : `The release failed (${response.status}).`
  );
}
