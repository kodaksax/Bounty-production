/**
 * The few facts a shared job link may show to someone who isn't signed in:
 * what the public share page already shows (supabase/functions/share-bounty).
 * The app itself can't read a job signed out.
 */
import { API_BASE_URL } from '../config/api';
import { fetchWithTimeout } from '../utils/fetch-with-timeout';

export interface SharedJobPreview {
  title: string;
  amount: number;
  isForHonor: boolean;
  location: string | null;
  /** Still taking offers. */
  open: boolean;
}

/** 'gone' only when the server says there is no such job; null when it couldn't be asked. */
export async function fetchSharedJobPreview(bountyId: string): Promise<SharedJobPreview | 'gone' | null> {
  try {
    const response = await fetchWithTimeout(
      `${API_BASE_URL}/share-bounty/${encodeURIComponent(bountyId)}?format=json`,
      { timeout: 6000, retries: 0, headers: { Accept: 'application/json' } }
    );
    const isJson = (response.headers?.get?.('content-type') ?? '').includes('application/json');
    if (!isJson) return null;
    if (response.status === 404) return 'gone';
    if (!response.ok) return null;
    const body = await response.json();
    if (typeof body?.title !== 'string') return null;
    return {
      title: body.title,
      amount: Number(body.amount) || 0,
      isForHonor: body.is_for_honor === true,
      location: typeof body.location === 'string' && body.location ? body.location : null,
      open: body.open === true,
    };
  } catch {
    return null;
  }
}
