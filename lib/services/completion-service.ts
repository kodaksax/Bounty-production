import { isSupabaseConfigured, supabase } from 'lib/supabase';
import { uniqueRealtimeTopic } from 'lib/utils/realtime-topic';
import { CURRENT_USER_ID, getCurrentUserId } from 'lib/utils/data-utils';
import getApiBaseFallback from 'lib/utils/dev-host';
import { logger } from 'lib/utils/error-logger';
import { getReachableApiBaseUrl } from 'lib/utils/network';
import { isSubmissionAlreadyPending, PROOF_NOT_UPLOADED, proofItemsNotUploaded } from 'lib/utils/work-submission';

import { API_BASE_URL } from 'lib/config/api';
import { analyticsService } from './analytics-service';
import { getHoursSinceClaimed } from './bounty-request-service';
import { bountyService } from './bounty-service';

const relayPreferredBase =
  (process.env.EXPO_PUBLIC_API_BASE_URL as string | undefined) ||
  (process.env.EXPO_PUBLIC_API_URL as string | undefined) ||
  (process.env.API_BASE_URL as string | undefined) ||
  'http://localhost:3001';

function getRelayApiBaseUrl(): string {
  const resolved = getReachableApiBaseUrl(relayPreferredBase, 3001);

  try {
    const isLocal = /^(https?:\/\/)?(localhost|127\.0\.0\.1)[:/]/i.test(resolved);
    if (isLocal) {
      const fallback = getApiBaseFallback();
      if (fallback) return fallback;
    }
  } catch {
    // ignore and use resolved value
  }

  return resolved.replace(/\/+$/, '');
}

function isEdgeFunctionsBase(url: string): boolean {
  return /\/functions\/v1\/?$/i.test(url);
}

async function postReadyViaEdgeFunction(bountyId: string, hunterId: string): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  const accessToken = data.session?.access_token;
  if (!accessToken) {
    throw new Error('Missing access token for edge function request');
  }

  const anonKey =
    (process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY as string | undefined)?.trim() ||
    (process.env.SUPABASE_ANON_KEY as string | undefined)?.trim() ||
    '';

  const response = await fetch(`${API_BASE_URL}/completion/ready`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      ...(anonKey ? { apikey: anonKey } : {}),
    },
    body: JSON.stringify({ bounty_id: bountyId, hunter_id: hunterId }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Edge function failed: ${text}`);
  }

  return true;
}

async function postReadyViaRelayApi(bountyId: string, hunterId: string): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  const accessToken = data.session?.access_token;
  const response = await fetch(
    `${getRelayApiBaseUrl()}/bounties/${encodeURIComponent(bountyId)}/ready`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      },
      body: JSON.stringify({ hunter_id: hunterId }),
    }
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Fallback API failed: ${text}`);
  }

  return true;
}

export interface CompletionSubmission {
  id?: string;
  bounty_id: string;
  hunter_id: string;
  message: string;
  proof_items: ProofItem[];
  submitted_at?: string;
  status: 'pending' | 'approved' | 'rejected' | 'revision_requested';
  poster_feedback?: string;
  revision_count?: number;
  /** Set by fn_process_completion_review_window when overdue work goes to a person at Bounty. */
  review_escalated_at?: string | null;
}

export interface ProofItem {
  id: string;
  type: 'image' | 'file';
  name: string;
  url?: string;
  uri?: string;
  size?: number;
  mimeType?: string;
}

function parseProofItems(raw: unknown): ProofItem[] {
  if (Array.isArray(raw)) return raw as ProofItem[];
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ProofItem[]) : [];
  } catch {
    return [];
  }
}

export interface Rating {
  id?: string;
  bounty_id: string;
  from_user_id: string;
  to_user_id: string;
  rating: number; // 1-5
  comment?: string;
  created_at?: string;
}

// Records the last logged getReady failure per bounty. The 3-second poll loop
// in subscribeReady calls getReady on every tick, so this stops one persistent
// failure from re-logging the same message every 3 seconds per posting.
const lastReadyFetchFailure = new Map<string, string>();

// Supabase client errors are plain objects like { message, code, details,
// hint }, not Error instances, so `err instanceof Error` fails for them. Pull
// the `.message` out before falling back to JSON.stringify, or callers end up
// logging (and deduping on) the serialized object instead of its message.
function normalizeCaughtError(err: unknown): Error {
  if (err instanceof Error) return err;
  if (typeof err === 'string') return new Error(err);
  if (err && typeof err === 'object' && typeof (err as any).message === 'string') {
    return new Error((err as any).message);
  }
  try {
    return new Error(JSON.stringify(err));
  } catch {
    return new Error(String(err));
  }
}

// Latest submission for a bounty, or null when it has none. Throws on a failed
// lookup; getSubmission() is the swallowing wrapper most callers want.
async function fetchLatestSubmission(bountyId: string): Promise<CompletionSubmission | null> {
  if (isSupabaseConfigured) {
    const { data, error } = await supabase
      .from('completion_submissions')
      .select('*')
      .eq('bounty_id', bountyId)
      .order('submitted_at', { ascending: false })
      .limit(1)
      .single();

    if (error) {
      if (error.code === 'PGRST116') return null; // No rows
      throw new Error(error?.message ?? JSON.stringify(error));
    }

    return {
      ...data,
      proof_items: parseProofItems(data.proof_items),
    } as CompletionSubmission;
  }

  const response = await fetch(`${API_BASE_URL}/api/completions/${bountyId}`);
  if (!response.ok) {
    if (response.status === 404) return null;
    throw new Error('Failed to fetch completion');
  }

  return await response.json();
}

export const completionService = {
  /**
   * Submit completion for review
   */
  async submitCompletion(
    submission: Omit<CompletionSubmission, 'id' | 'submitted_at' | 'status'>
  ): Promise<CompletionSubmission | null> {
    try {
      // Proof the poster couldn't open (an on-device cache key or file path
      // from a failed upload) is never sent as if it were uploaded.
      const notUploaded = proofItemsNotUploaded(submission.proof_items);
      if (notUploaded.length > 0) {
        throw Object.assign(
          new Error(`${PROOF_NOT_UPLOADED}: ${notUploaded.length} proof item(s) have no http(s) URL`),
          { code: PROOF_NOT_UPLOADED }
        );
      }

      if (isSupabaseConfigured) {
        // Prevent duplicate pending submissions for the same bounty + hunter
        const readPending = () =>
          supabase
            .from('completion_submissions')
            .select('*')
            .eq('bounty_id', submission.bounty_id)
            .eq('hunter_id', submission.hunter_id)
            .eq('status', 'pending')
            .order('submitted_at', { ascending: false })
            .limit(1)
            .maybeSingle();
        const { data: existing, error: fetchErr } = await readPending();

        if (fetchErr) throw fetchErr;
        if (existing) {
          // Return the existing pending submission instead of creating a duplicate
          return {
            ...existing,
            proof_items: parseProofItems(existing.proof_items),
          } as CompletionSubmission;
        }

        const { data, error } = await supabase
          .from('completion_submissions')
          .insert({
            ...submission,
            status: 'pending',
            submitted_at: new Date().toISOString(),
            proof_items: JSON.stringify(submission.proof_items),
          })
          .select('*')
          .single();

        if (error) {
          // A double submit (two taps, or a retry after a dropped response):
          // the server already holds this helper's pending work for the job,
          // which is the outcome they asked for.
          if (isSubmissionAlreadyPending(error)) {
            const { data: pending } = await readPending();
            return (
              pending
                ? { ...pending, proof_items: parseProofItems(pending.proof_items) }
                : { ...submission, status: 'pending' }
            ) as CompletionSubmission;
          }
          // Keep the server's code (and the guard's reason in the message) so
          // the screen can say why it was refused.
          throw Object.assign(new Error(error?.message ?? JSON.stringify(error)), {
            code: (error as { code?: string })?.code,
          });
        }

        // Canonical `completion_submitted` — the hunter submitted completed
        // work for the poster's review. Only fires for a genuinely NEW
        // submission row (the dedupe branch above returns early), so it stays
        // 1:1 with real submissions. Fire-and-forget with an explicit .catch so
        // a rejected analytics promise can never bubble or reject the caller.
        void analyticsService
          .trackEvent('completion_submitted', {
            role: 'hunter',
            bounty_id: String(submission.bounty_id),
            hunter_id: String(submission.hunter_id),
            proof_item_count: submission.proof_items?.length ?? 0,
            has_message: !!submission.message?.trim(),
          })
          .catch(() => {});

        // The poster's "work submitted for review" notification is enqueued by
        // the `trg_completion_submission_notification` database trigger (see
        // 20260812000000_notify_poster_on_completion_submission.sql), NOT here.
        //
        // This used to insert into notifications_outbox directly from the client.
        // That could never work: the table has RLS enabled with zero policies
        // because it is service-role only, so every insert was rejected and the
        // error swallowed as a best-effort warning — posters silently received
        // nothing. The trigger runs SECURITY DEFINER, so it is not subject to
        // that restriction and cannot be bypassed by a caller that forgets it.

        // A successful insert must not read as a failure because its proof
        // list came back in another shape.
        return {
          ...data,
          proof_items: parseProofItems(data.proof_items),
        } as CompletionSubmission;
      }

      const response = await fetch(`${API_BASE_URL}/api/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...submission,
          status: 'pending',
        }),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to submit completion: ${errorText}`);
      }

      return await response.json();
    } catch (err) {
      // supabase-js errors are plain objects: keep their message and code
      // (a dropped connection must still read as one) instead of "Unknown error".
      const error =
        err instanceof Error
          ? err
          : Object.assign(normalizeCaughtError(err), { code: (err as { code?: string } | null)?.code });
      logger.error('Error submitting completion', { submission, error });
      throw error;
    }
  },

  /**
   * Subscribe to completion_submissions changes for a bounty. Calls onUpdate with the latest submission or null.
   * Returns an unsubscribe function.
   */
  subscribeSubmission(
    bountyId: string,
    onUpdate: (submission: CompletionSubmission | null) => void
  ) {
    let mounted = true;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    // Polling is a true fallback now: it only runs before the realtime channel
    // confirms SUBSCRIBED, and resumes if the channel later drops/errors.
    const startPolling = () => {
      if (pollInterval || !mounted) return;
      pollInterval = (globalThis as any).setInterval(async () => {
        if (!mounted) return;
        const rec = await (completionService as any).getSubmission(bountyId);
        onUpdate(rec);
      }, 3000);

      if (process.env.NODE_ENV === 'test') {
        const _i = pollInterval as any;
        if (typeof _i?.unref === 'function') {
          try {
            _i.unref();
          } catch {
            /* ignore */
          }
        }
        (globalThis as any).__BACKGROUND_INTERVALS =
          (globalThis as any).__BACKGROUND_INTERVALS || [];
        (globalThis as any).__BACKGROUND_INTERVALS.push(pollInterval);
      }
    };

    const stopPolling = () => {
      if (pollInterval) {
        (globalThis as any).clearInterval(pollInterval);
        pollInterval = null;
      }
    };

    if (isSupabaseConfigured) {
      try {
        channel = supabase
          .channel(uniqueRealtimeTopic(`completion_submissions:${bountyId}`))
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'completion_submissions',
              filter: `bounty_id=eq.${bountyId}`,
            },
            async () => {
              const latest = await (completionService as any).getSubmission(bountyId);
              onUpdate(latest);
            }
          )
          .subscribe(status => {
            if (status === 'SUBSCRIBED') {
              stopPolling();
            } else if (
              status === 'CHANNEL_ERROR' ||
              status === 'TIMED_OUT' ||
              status === 'CLOSED'
            ) {
              startPolling();
            }
          });
        // Safety net until the SUBSCRIBED confirmation above arrives.
        startPolling();
      } catch (e) {
        logger.warning('Realtime submission subscription failed, falling back to polling', {
          bountyId,
          error: (e as any)?.message,
        });
        startPolling();
      }
    } else {
      startPolling();
    }

    // initial fetch
    (async () => {
      const r = await completionService.getSubmission(bountyId);
      onUpdate(r);
    })();

    return () => {
      mounted = false;
      stopPolling();
      if (channel) {
        try {
          supabase.removeChannel(channel);
        } catch {
          /* ignore */
        }
      }
    };
  },

  /**
   * Batch version of getSubmission(): returns the latest submission per bounty
   * for the given ids, keyed by bounty id.
   *
   * The Postings screen needs submission state for a whole list at once (its
   * status filters depend on it); fetching one row at a time would mean an
   * extra round trip per card. Bounties with no submission are simply absent
   * from the map. Failures resolve to an empty map — a filter chip degrading to
   * "no submissions yet" is better than a screen that fails to render — unless
   * `throwOnError` is set, for callers that keep last-known state instead.
   */
  async getLatestSubmissionsForBounties(
    bountyIds: string[],
    options?: { throwOnError?: boolean }
  ): Promise<Map<string, CompletionSubmission>> {
    const ids = Array.from(new Set((bountyIds || []).map(String).filter(Boolean)));
    const latest = new Map<string, CompletionSubmission>();
    if (ids.length === 0) return latest;

    try {
      if (isSupabaseConfigured) {
        const { data, error } = await supabase
          .from('completion_submissions')
          .select('*')
          .in('bounty_id', ids)
          .order('submitted_at', { ascending: false });

        if (error) throw new Error(error?.message ?? JSON.stringify(error));

        // Rows arrive newest-first, so the first row seen for a bounty is its
        // latest submission — matching what getSubmission() returns.
        for (const row of data || []) {
          const key = String(row.bounty_id);
          if (latest.has(key)) continue;
          latest.set(key, {
            ...row,
            proof_items: parseProofItems(row.proof_items),
          } as CompletionSubmission);
        }
        return latest;
      }

      const results = await Promise.all(
        ids.map(id =>
          options?.throwOnError ? fetchLatestSubmission(id) : completionService.getSubmission(id)
        )
      );
      results.forEach((submission, index) => {
        if (submission) latest.set(ids[index], submission);
      });
      return latest;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error batch fetching completions', { count: ids.length, error });
      if (options?.throwOnError) throw error;
      return latest;
    }
  },

  /**
   * Get completion submission for a bounty
   */
  async getSubmission(bountyId: string): Promise<CompletionSubmission | null> {
    try {
      return await fetchLatestSubmission(bountyId);
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error fetching completion', { bountyId, error });
      return null;
    }
  },

  /**
   * Returns the latest submission belonging to the hunter currently accepted
   * for a bounty. Unlike getSubmission(), failures are intentionally exposed
   * so a poster never mistakes an unavailable proof record for no proof.
   */
  async getSubmissionForReview(
    bountyId: string,
    hunterId: string
  ): Promise<CompletionSubmission | null> {
    if (!bountyId || !hunterId) {
      throw new Error('A bounty and accepted hunter are required to load completion proof.');
    }

    if (isSupabaseConfigured) {
      const { data, error } = await supabase
        .from('completion_submissions')
        .select('*')
        .eq('bounty_id', bountyId)
        .eq('hunter_id', hunterId)
        .order('submitted_at', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) {
        throw new Error(error.message || 'Failed to load completion proof.');
      }
      if (!data) return null;
      if (
        String(data.bounty_id) !== String(bountyId) ||
        String(data.hunter_id) !== String(hunterId)
      ) {
        throw new Error('Completion proof does not match the accepted hunter.');
      }

      return {
        ...data,
        proof_items: parseProofItems(data.proof_items),
      } as CompletionSubmission;
    }

    const response = await fetch(
      `${API_BASE_URL}/api/completions/${encodeURIComponent(bountyId)}?hunterId=${encodeURIComponent(hunterId)}`
    );
    if (!response.ok) {
      if (response.status === 404) return null;
      throw new Error('Failed to load completion proof.');
    }
    const submission = (await response.json()) as CompletionSubmission;
    if (
      String(submission.bounty_id) !== String(bountyId) ||
      String(submission.hunter_id) !== String(hunterId)
    ) {
      throw new Error('Completion proof does not match the accepted hunter.');
    }
    return { ...submission, proof_items: parseProofItems(submission.proof_items) };
  },

  /**
   * Mark the bounty as 'ready' for review by a hunter (persistence for Ready-to-Submit flag)
   */
  async markReady(bountyId: string, hunterId: string): Promise<boolean> {
    try {
      if (!bountyId || !hunterId) {
        logger.error('Error marking ready', {
          bountyId,
          hunterId,
          error: 'Missing bountyId or hunterId',
        });
        return false;
      }

      if (isSupabaseConfigured) {
        // `completion_ready` is service-role-only in production. Route through
        // the Edge Function instead of attempting a client-side write that RLS
        // will reject.
        if (isEdgeFunctionsBase(API_BASE_URL)) {
          try {
            return await postReadyViaEdgeFunction(bountyId, hunterId);
          } catch (edgeError) {
            try {
              return await postReadyViaRelayApi(bountyId, hunterId);
            } catch (relayError) {
              const normalizedEdgeError =
                edgeError instanceof Error ? edgeError : new Error(String(edgeError));
              const normalizedRelayError =
                relayError instanceof Error ? relayError : new Error(String(relayError));

              logger.warning('Completion ready backend request failed', {
                bountyId,
                hunterId,
                edgeError: normalizedEdgeError,
                relayError: normalizedRelayError,
              });

              throw normalizedRelayError;
            }
          }
        }

        try {
          // Some Postgres deployments may not have a unique constraint matching
          // the provided ON CONFLICT target. To avoid hard failure, perform a
          // safe read-then-insert/update flow instead of relying on upsert with
          // an ON CONFLICT clause which requires a matching unique index.
          const now = new Date().toISOString();
          const payload = {
            bounty_id: bountyId,
            hunter_id: hunterId,
            ready_at: now,
          };

          // Try to perform an atomic upsert using Postgres' ON CONFLICT. This
          // prevents a race where two clients simultaneously try to insert the
          // same record. If the database doesn't have a unique index for the
          // conflict target (some deployments may not), fall back to the
          // existing safe read-then-insert/update flow.
          try {
            // Use an array payload for upsert to match supabase client expectations
            const qb = supabase.from('completion_ready') as any;

            if (qb && typeof qb.upsert === 'function') {
              const { error: upsertErr } = await qb.upsert([payload], {
                onConflict: 'bounty_id,hunter_id',
              });
              if (!upsertErr) return true;

              const upsertMsg = (upsertErr as any)?.message || String(upsertErr);
              if (!/unique|on conflict|constraint/i.test(upsertMsg)) {
                const message = upsertMsg || JSON.stringify(upsertErr);
                throw new Error(message);
              }
              // else: fall through to fallback
            } else {
              // Supabase client or its mock doesn't support upsert; use fallback
              // read-then-insert/update flow instead of throwing.
              /* intentionally fall through */
            }
          } catch (e) {
            const emsg = e instanceof Error ? e.message : String(e);
            if (!/unique|on conflict|constraint/i.test(emsg)) {
              // Non-ON CONFLICT related error — rethrow for outer handler
              throw e;
            }
            // else: fall back to safe read-then-insert/update below
          }

          // Fallback: safe read-then-insert/update flow for DBs without the
          // required unique index. This preserves previous behavior but only
          // runs when upsert cannot be used.
          const { data: existing, error: fetchErr } = await supabase
            .from('completion_ready')
            .select('*')
            .eq('bounty_id', bountyId)
            .eq('hunter_id', hunterId)
            .limit(1)
            .maybeSingle();

          if (fetchErr) {
            const message = (fetchErr as any)?.message || JSON.stringify(fetchErr);
            throw new Error(message);
          }

          if (existing) {
            const { error: updErr } = await supabase
              .from('completion_ready')
              .update({ ready_at: now })
              .eq('bounty_id', bountyId)
              .eq('hunter_id', hunterId);

            if (updErr) {
              const message = (updErr as any)?.message || JSON.stringify(updErr);
              throw new Error(message);
            }
            return true;
          }

          // No existing record — insert a new one
          const { error: insErr } = await supabase.from('completion_ready').insert(payload);

          if (insErr) {
            const message = (insErr as any)?.message || JSON.stringify(insErr);
            throw new Error(message);
          }

          return true;
        } catch (e) {
          // If this looks like a row-level security / permission error,
          // fall back to the server API instead of failing in the client.
          const emsg = e instanceof Error ? e.message : String(e);
          if (/row-level security|permission|forbidden|not authorized/i.test(emsg)) {
            try {
              if (isEdgeFunctionsBase(API_BASE_URL)) {
                return await postReadyViaEdgeFunction(bountyId, hunterId);
              }

              return await postReadyViaRelayApi(bountyId, hunterId);
            } catch (edgeOrRelayErr) {
              // If edge routing is configured but the function is missing or unavailable,
              // try the relay backend as a last resort before failing.
              if (isEdgeFunctionsBase(API_BASE_URL)) {
                try {
                  return await postReadyViaRelayApi(bountyId, hunterId);
                } catch {
                  // fall through to throw original error below
                }
              }

              const message =
                edgeOrRelayErr instanceof Error ? edgeOrRelayErr.message : String(edgeOrRelayErr);
              throw new Error(message);
            }
          }

          // rethrow other errors to be handled by the outer catch
          throw e;
        }
      }

      if (isEdgeFunctionsBase(API_BASE_URL)) {
        return await postReadyViaEdgeFunction(bountyId, hunterId);
      }

      return await postReadyViaRelayApi(bountyId, hunterId);
    } catch (err) {
      const normalized = normalizeCaughtError(err);
      logger.error('Error marking ready', {
        bountyId,
        hunterId,
        message: normalized.message,
        stack: normalized.stack,
      });
      return false;
    }
  },

  /**
   * Get the ready record for a bounty
   */
  async getReady(
    bountyId: string
  ): Promise<{ bounty_id: string; hunter_id: string; ready_at: string } | null> {
    try {
      let record: { bounty_id: string; hunter_id: string; ready_at: string } | null = null;

      if (isSupabaseConfigured) {
        const { data, error } = await supabase
          .from('completion_ready')
          .select('*')
          .eq('bounty_id', bountyId)
          .limit(1)
          .maybeSingle();

        if (error) throw error;
        record = data || null;
      } else {
        const response = await fetch(`${API_BASE_URL}/api/completions/${bountyId}/ready`);
        if (!response.ok) {
          if (response.status !== 404) throw new Error('Failed to fetch ready state');
        } else {
          record = await response.json();
        }
      }

      // Clear any prior failure so a new failure episode logs again.
      lastReadyFetchFailure.delete(bountyId);
      return record;
    } catch (err) {
      // Callers treat a missing ready state as non-fatal. Both console.error
      // AND console.warn paint a LogBox banner over the bottom nav in dev
      // builds, so this can't go through logger.error OR logger.warning --
      // use logger.info, the only level that routes to plain console.log.
      // Skip the log entirely when the poll loop re-fires the same failure.
      const normalized = normalizeCaughtError(err);
      if (lastReadyFetchFailure.get(bountyId) !== normalized.message) {
        lastReadyFetchFailure.set(bountyId, normalized.message);
        logger.info('Error fetching ready state', { bountyId, error: normalized.message });
      }
      return null;
    }
  },

  /**
   * Subscribe to ready-state updates for a bounty. Returns an unsubscribe function.
   * Tries realtime subscription when Supabase is configured; falls back to polling every 3s.
   */
  subscribeReady(
    bountyId: string,
    onUpdate: (record: { bounty_id: string; hunter_id: string; ready_at: string } | null) => void
  ) {
    let mounted = true;
    let pollInterval: ReturnType<typeof setInterval> | null = null;
    let channel: ReturnType<typeof supabase.channel> | null = null;

    // Polling is a true fallback now: it only runs before the realtime channel
    // confirms SUBSCRIBED, and resumes if the channel later drops/errors.
    const startPolling = () => {
      if (pollInterval || !mounted) return;
      pollInterval = (globalThis as any).setInterval(async () => {
        if (!mounted) return;
        const record = await (completionService as any).getReady(bountyId);
        onUpdate(record);
      }, 3000);

      if (process.env.NODE_ENV === 'test') {
        const _i = pollInterval as any;
        if (typeof _i?.unref === 'function') {
          try {
            _i.unref();
          } catch {
            /* ignore */
          }
        }
        (globalThis as any).__BACKGROUND_INTERVALS =
          (globalThis as any).__BACKGROUND_INTERVALS || [];
        (globalThis as any).__BACKGROUND_INTERVALS.push(pollInterval);
      }
    };

    const stopPolling = () => {
      if (pollInterval) {
        (globalThis as any).clearInterval(pollInterval);
        pollInterval = null;
      }
    };

    if (isSupabaseConfigured) {
      try {
        channel = supabase
          .channel(uniqueRealtimeTopic(`completion_ready:${bountyId}`))
          .on(
            'postgres_changes',
            {
              event: '*',
              schema: 'public',
              table: 'completion_ready',
              filter: `bounty_id=eq.${bountyId}`,
            },
            (payload: any) => {
              onUpdate(payload.new || null);
            }
          )
          .subscribe(status => {
            if (status === 'SUBSCRIBED') {
              stopPolling();
            } else if (
              status === 'CHANNEL_ERROR' ||
              status === 'TIMED_OUT' ||
              status === 'CLOSED'
            ) {
              startPolling();
            }
          });
        // Safety net until the SUBSCRIBED confirmation above arrives.
        startPolling();
      } catch (e) {
        logger.warning('Realtime subscription failed, falling back to polling', {
          bountyId,
          error: (e as any)?.message,
        });
        startPolling();
      }
    } else {
      startPolling();
    }

    // Initial fetch
    (async () => {
      const r = await completionService.getReady(bountyId);
      onUpdate(r);
    })();

    return () => {
      mounted = false;
      stopPolling();
      if (channel) {
        try {
          supabase.removeChannel(channel);
        } catch {
          /* ignore */
        }
      }
    };
  },

  /**
   * Approve completion (poster action)
   */
  async approveCompletion(submissionId: string): Promise<boolean> {
    try {
      if (isSupabaseConfigured) {
        const { error } = await supabase
          .from('completion_submissions')
          // reviewed_at doubles as the watermark fn_remind_pending_hunter_ratings
          // uses to decide whether a poster is overdue on rating this hunter --
          // see supabase/migrations/20260914150000_ratings_completion_loop.sql.
          .update({ status: 'approved', reviewed_at: new Date().toISOString() })
          .eq('id', submissionId);

        if (error) throw error;
        return true;
      }

      const response = await fetch(`${API_BASE_URL}/api/completions/${submissionId}/approve`, {
        method: 'POST',
      });

      if (!response.ok) {
        throw new Error('Failed to approve completion');
      }

      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error approving completion', { submissionId, error });
      throw error;
    }
  },

  /**
   * Approve submission and complete bounty (combined poster action)
   * This wraps approveCompletion and also updates bounty status to completed.
   * Note: Caller is responsible for releasing escrow funds if needed.
   */
  async approveSubmission(
    bountyId: string,
    options?: { posterFeedback?: string; rating?: number }
  ): Promise<boolean> {
    try {
      // Get the submission first
      const submission = await completionService.getSubmission(bountyId);
      if (!submission) {
        throw new Error('No submission found for bounty');
      }

      // Approve the submission
      await completionService.approveCompletion(submission.id!);

      // Update bounty status
      // Note: bounty IDs may be UUID strings; do NOT coerce to Number() (causes NaN)
      // Best-effort, as before update() threw (SBA-10): the submission is
      // already approved, and failing the approval here would misreport it.
      await bountyService
        .update(bountyId, { status: 'completed', completed_at: new Date().toISOString() })
        .catch(err => logger.error('approveSubmission: bounty status not updated', { bountyId, error: { message: err?.message } }));

      // Funnel: bounty marked complete via the poster approving submitted
      // work — the third real completion path, alongside payout.tsx's
      // release/mark-complete. Best-effort: analytics must never block or
      // fail a successful approval.
      try {
        const { data: bountyRow } = await supabase
          .from('bounties')
          .select('amount, is_for_honor')
          .eq('id', bountyId)
          .maybeSingle();
        const hoursFromClaim = await getHoursSinceClaimed(bountyId);
        analyticsService.trackEvent('bounty_completed', {
          bountyId: String(bountyId),
          // Same key completion_submitted/escrow_released use, so the three
          // join on one property. bountyId stays for existing insights.
          bounty_id: String(bountyId),
          via: 'approve_submission',
          isForHonor: Boolean((bountyRow as any)?.is_for_honor),
          amount: Number((bountyRow as any)?.amount ?? 0),
          is_onboarding_demo: false,
          hours_from_claim_to_completion: hoursFromClaim,
        });
      } catch {
        /* analytics is best-effort */
      }

      // The hunter's "Work Approved!" notification (and the follow-up rating
      // prompt) are enqueued by the `trg_completion_review_notification`
      // database trigger, which fires on the completion_submissions status
      // transition performed by approveCompletion() above.
      //
      // This used to enqueue from the client, which could never work:
      // notifications_outbox is service-role only (RLS enabled, no policies),
      // so the insert was always rejected and the error swallowed. Hunters have
      // received no approval notification since 20260623 removed the 'completed'
      // branch from handle_bounty_status_notification on the assumption that
      // this client path was covering it.

      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error approving submission', { bountyId, error });
      throw error;
    }
  },

  /**
   * Request revision (poster action)
   */
  async requestRevision(submissionId: string, feedback: string): Promise<boolean> {
    try {
      if (isSupabaseConfigured) {
        // Get submission details first to find bounty and hunter
        const { data: submission, error: fetchError } = await supabase
          .from('completion_submissions')
          .select(
            `
            bounty_id, 
            hunter_id,
            bounties:bounty_id (
              title
            )
          `
          )
          .eq('id', submissionId)
          .single();

        if (fetchError) throw fetchError;

        // Update submission status and feedback
        const { error } = await supabase
          .from('completion_submissions')
          .update({
            status: 'revision_requested',
            poster_feedback: feedback,
          })
          .eq('id', submissionId);

        if (error) throw error;

        // Get bounty title for notifications
        const bountyTitle = (submission as any)?.bounties?.title || 'Bounty';

        // Send (or create + send) system message to bounty conversation
        if (submission?.bounty_id) {
          try {
            const { messageService } = await import('./message-service');
            const hunterId = String(submission.hunter_id);
            const all = await messageService.getConversations();
            // This job's thread WITH this helper: a poster's job also has a
            // thread with every person who made an offer, so the job alone
            // could pick someone else's.
            let bountyConversation = all.find(
              c =>
                String(c.bountyId) === String(submission.bounty_id) &&
                !c.isGroup &&
                (c.participantIds || []).map(String).includes(hunterId)
            );
            // Fallback: attempt to create a conversation if none exists yet
            if (!bountyConversation) {
              try {
                bountyConversation = await messageService.getOrCreateJobConversation(
                  hunterId,
                  `Bounty ${submission.bounty_id}`,
                  submission.bounty_id
                );
              } catch (convErr) {
                logger.warning('Failed to auto-create bounty conversation for revision', {
                  error: convErr,
                });
              }
            }
            if (bountyConversation) {
              const currentUserId = getCurrentUserId();
              await messageService.sendMessage(
                bountyConversation.id,
                `🔄 Revision requested: ${feedback}`,
                currentUserId
              );
            }
          } catch (msgErr) {
            logger.warning('Failed to send revision system message', { error: msgErr });
          }
        }

        // The hunter's "Revision Requested" notification is enqueued by the
        // `trg_completion_review_notification` database trigger, which fires on
        // the status update above and reads poster_feedback from the row. The
        // client insert this replaced was always rejected by RLS on the
        // service-role-only notifications_outbox table.

        return true;
      }

      const response = await fetch(
        `${API_BASE_URL}/api/completions/${submissionId}/request-revision`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ feedback }),
        }
      );

      if (!response.ok) {
        throw new Error('Failed to request revision');
      }

      return true;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error requesting revision', { submissionId, error });
      throw error;
    }
  },

  /**
   * Submit rating
   */
  async submitRating(rating: Omit<Rating, 'id' | 'created_at'>): Promise<Rating | null> {
    try {
      // created_at is stamped by the server (trg_ratings_guard ignores any
      // client value), so it is not sent.
      const payload: Omit<Rating, 'id' | 'created_at'> = { ...rating };

      // Defensive: ensure from_user_id/to_user_id look valid. If from_user_id is empty,
      // try to populate from current session helper. This prevents inserting empty strings
      // into UUID columns which causes DB errors like "invalid input syntax for type uuid: \"\"".

      let sessionUserId: string | null = null;
      if (isSupabaseConfigured) {
        try {
          const { data } = await supabase.auth.getSession();
          sessionUserId = data?.session?.user?.id ?? null;
        } catch {
          sessionUserId = null;
        }
      }

      if (
        !payload.from_user_id ||
        String(payload.from_user_id).trim() === '' ||
        payload.from_user_id === CURRENT_USER_ID
      ) {
        if (sessionUserId) {
          payload.from_user_id = sessionUserId;
        }
      }

      if (!payload.from_user_id || String(payload.from_user_id).trim() === '') {
        const uid = getCurrentUserId();
        if (uid) payload.from_user_id = uid;
      }

      if (!payload.from_user_id || !payload.to_user_id) {
        throw new Error(
          'Missing required rating fields: from_user_id and to_user_id must be provided'
        );
      }

      if (payload.rating < 1 || payload.rating > 5) {
        throw new Error('Rating must be between 1 and 5');
      }

      if (isSupabaseConfigured) {
        const { data, error } = await supabase.from('ratings').insert(payload).select('*').single();

        if (!error) {
          return data as Rating;
        }

        if (error.code === '23505') {
          // ratings_bounty_from_to_uidx already has a row for this
          // (bounty, rater, ratee) triple -- a duplicate submission (double
          // tap, or re-opening the rating step after already rating).
          // Treat as a no-op success rather than surfacing "Rating Error" for
          // something that already succeeded.
          logger.warning('Duplicate rating submission ignored', { rating: payload });
          return null;
        }

        // No fallback store: every rating must pass the transaction check on
        // `ratings` (20261002160000). The old `user_ratings` fallback fired on
        // any error mentioning "relation" -- which includes every CHECK
        // violation -- and wrote to an ungated table instead.
        throw new Error(error?.message ?? JSON.stringify(error));
      }

      const response = await fetch(`${API_BASE_URL}/api/ratings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errText = await response.text();
        throw new Error(`Failed to submit rating: ${errText}`);
      }

      return await response.json();
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error submitting rating', { rating, error });
      throw error;
    }
  },

  /**
   * Get ratings for a user
   */
  async getUserRatings(userId: string): Promise<Rating[]> {
    try {
      if (isSupabaseConfigured) {
        const { data, error } = await supabase
          .from('ratings')
          .select('*')
          .eq('to_user_id', userId)
          .order('created_at', { ascending: false });

        if (error) throw error;
        // RLS returns only ratings that count as reputation (plus the
        // caller's own), so this is the same set the profile stats count.
        return (data as Rating[]) || [];
      }

      const response = await fetch(`${API_BASE_URL}/api/ratings/user/${userId}`);
      if (!response.ok) {
        throw new Error('Failed to fetch ratings');
      }

      return await response.json();
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error fetching user ratings', { userId, error });
      return [];
    }
  },
};
