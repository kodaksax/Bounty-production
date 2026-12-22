import NetInfo from '@react-native-community/netinfo';
import { validateRequirements, requirementsFingerprint } from '../capabilities';
import { CAPABILITY_UNAVAILABLE } from './capability-service';
import { HUNTER_CAPABILITIES_ENABLED } from '../feature-flags';
import type { Bounty, BountyStatus } from 'lib/services/database.types';
import { isSupabaseConfigured, supabase } from 'lib/supabase';
import { validateContactInfo, validateTitle } from 'lib/utils/bounty-validation';
import { getAccountStatusErrorMessage } from 'lib/utils/account-status-errors';
import { logger } from 'lib/utils/error-logger';
import { getReachableApiBaseUrl } from 'lib/utils/network';
import { usableName } from 'lib/utils/placeholder-name';
import { escapeIlike, quotePostgrestValue } from 'lib/utils/postgrest-utils';
import { analyticsService } from './analytics-service';
import { BountyUpdateError, toBountyUpdateError } from './bounty-update-error';
import { offlineQueueService } from './offline-queue-service';

// UUID validation pattern used to guard PostgREST OR filter strings against injection.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Explicit column allowlist for browse/feed/search queries (anyone can see
// an open bounty pre-acceptance). Excludes `latitude`, `longitude`, `unit` and
// `geom`. Since 20261001160000_bounty_location_privacy.sql the exact values
// are not on this table at all: `location` is a "City, ST" label, the address
// lives in bounty_private_locations, and get_bounty_exact_location() is the
// only client path to it (poster; accepted hunter while active). Render with
// formatPublicLocation() from lib/utils/public-location. `search_tsv` is a
// server-only search index column, not meant for client consumption.
export const FEED_SAFE_BOUNTY_COLUMNS = [
  'id', 'title', 'description', 'amount', 'is_for_honor', 'location', 'timeline',
  'skills_required', 'poster_id', 'user_id', 'status', 'work_type', 'is_time_sensitive',
  'deadline', 'attachments', 'attachments_json', 'created_at', 'updated_at',
  'average_rating', 'rating_count', 'accepted_request_id', 'completed_at', 'username',
  'avatar', 'accepted_by', 'is_stale', 'stale_reason', 'stale_detected_at', 'category',
  'schedule_type', 'start_date', 'end_date', 'latest_arrival_time', 'duration_minutes',
  'conditional_end_note', 'expiry_notified_at', 'zip_code', 'payment_architecture_version',
  'approx_latitude', 'approx_longitude', 'neighborhood', 'is_test',
  ...(HUNTER_CAPABILITIES_ENABLED ? ['requirements_payload', 'requirements_taxonomy_version', 'requirements_provenance',
    'requirements_revision', 'requirements_confirmed_at'] : []),
].join(', ');

// Statuses a hunter can meaningfully browse. Used as the fallback when a search
// carries no explicit status filter, so an empty/omitted selection can never
// widen the query to `cancelled` / `deleted` / `disputed` / `archived` rows the
// search UI offers no chip for and a hunter cannot act on.
// See app/tabs/search.tsx (status chips) — this list must stay a superset of them.
export const BROWSABLE_BOUNTY_STATUSES = ['open', 'in_progress', 'completed'];

// Lazy-load wsAdapter to avoid circular dependencies
// Type for wsAdapter interface
interface WsAdapter {
  isConnected(): boolean;
  send(type: string, data: any): void;
}

let wsAdapterInstance: WsAdapter | null = null;
async function getWsAdapter(): Promise<WsAdapter> {
  if (!wsAdapterInstance) {
    const { wsAdapter } = await import('./websocket-adapter');
    wsAdapterInstance = wsAdapter;
  }
  return wsAdapterInstance;
}

// Attach poster username/avatar to bounty rows.
//
// Reads `public_profiles`, NOT `profiles`. The base table's SELECT RLS only
// permits `auth.uid() = id` (every permissive cross-user policy was dropped by
// 20260719060100_drop_redundant_permissive_profiles_select_authenticated_policy.sql),
// so querying `profiles` here returns only the caller's own row -- which made the
// feed show nothing but the caller's own bounties. `public_profiles` is the
// curated safe-columns view that intentionally bypasses base-table RLS for
// exactly this purpose. See docs/withdrawals/08-profiles-rls-migration-strategy.md.
//
// `throwOnError` lets callers that filter on `username` (getAll drops rows with
// no poster profile) tell a failed lookup apart from deleted posters: without
// it, a dropped connection here leaves every username unset and the caller
// filters the whole page away, which renders as an empty feed, not an error.
async function attachProfilesToBounties(items: any[], opts?: { throwOnError?: boolean }) {
  if (!items || items.length === 0) return items;
  try {
    const ids = Array.from(new Set(items.map(i => i.poster_id).filter(Boolean)));
    if (ids.length === 0) return items;
    const { data: profiles, error } = await supabase
      .from('public_profiles')
      .select('id, username, avatar')
      .in('id', ids);

    if (error) {
      if (opts?.throwOnError) {
        // Keep the PostgREST error (code/details/hint) reachable as `cause`.
        const wrapped: Error & { cause?: unknown } = new Error(
          (error as any)?.message ?? 'Could not fetch poster profiles'
        );
        wrapped.cause = error;
        throw wrapped;
      }
      logger.warning('Could not fetch profiles for bounties fallback', { error });
      return items.map((it: any) => ({ ...it }));
    }

    const map = new Map<string, any>();
    (profiles || []).forEach((p: any) => map.set(String(p.id), p));
    return items.map((it: any) => ({
      ...it,
      username: map.get(String(it.poster_id))?.username,
      poster_avatar: map.get(String(it.poster_id))?.avatar,
    }));
  } catch (e) {
    if (opts?.throwOnError) throw e;
    // If anything goes wrong, return original items
    logger.warning('attachProfilesToBounties fallback failed', { error: (e as any)?.message });
    return items;
  }
}

// API Configuration
function getApiBaseUrl() {
  const preferred =
    (process.env.EXPO_PUBLIC_API_BASE_URL as string | undefined) ||
    (process.env.API_BASE_URL as string | undefined) ||
    'http://localhost:3001';
  const base = getReachableApiBaseUrl(preferred, 3001);
  logOnce('bounties:apiBase', 'warn', `Using API base: ${base}`);
  return base;
}

// Simple once-per-key logger to avoid spamming console when backend is offline
const emitted: Record<string, boolean> = {};
function logOnce(key: string, level: 'error' | 'warn', message: string, meta?: any) {
  if (emitted[key]) return;
  emitted[key] = true;
  if (level === 'error') {
    logger.error(message, meta);
  } else {
    if (typeof (logger as any).warning === 'function') {
      (logger as any).warning(message, meta);
    } else {
      logger.error(message, meta);
    }
  }
}

// Spam prevention constants
const DAILY_BOUNTY_LIMIT = 10; // Maximum bounties a user can create per day
const MIN_TITLE_LENGTH_FOR_DUPLICATE_CHECK = 10; // Minimum title length for substring matching

/**
 * Escape a user-supplied query string before embedding it in a Supabase/PostgREST
 * `.or(...)` filter that uses `ILIKE`.
 *
 * This value needs to be safe in two syntactic contexts:
 * 1. PostgreSQL `ILIKE` patterns, where `%`, `_`, and `\` are special.
 * 2. PostgREST logic strings, where `,`, `(`, and `)` can change filter parsing
 *    (e.g. a query containing a comma would split the filter into two conditions).
 */
// Using `escapeIlike` and `quotePostgrestValue` from lib/utils/postgrest-utils

/**
 * E2E-20: bounties.work_type has a database default of 'online', so a create
 * that leaves it out turns an in-person job "Online" (no distance on offers,
 * no address). Every create says which it is; a missing one is a bug in the
 * caller, so it fails loudly rather than quietly becoming 'online'.
 */
export const WORK_TYPE_REQUIRED = 'Choose whether the job is in person or online.';

/** What bountyService.deleteWithOutcome did. */
export type BountyDeleteOutcome = 'deleted' | 'money_held' | 'failed';

/** SQLSTATE the server raises when a delete would hide money held on the job. */
export const BOUNTY_DELETE_MONEY_HELD_CODE = '55000';

/** Shown when a poster tries to delete a job that still holds their money. */
export const BOUNTY_DELETE_MONEY_HELD_MESSAGE =
  "Your money is still held for this job, so it can't be deleted. Cancel the job instead: cancelling returns your money.";
export function assertWorkType(bounty: { work_type?: unknown }): void {
  if (bounty.work_type !== 'online' && bounty.work_type !== 'in_person') {
    logger.error('Bounty create without work_type', { work_type: bounty.work_type });
    throw new Error(WORK_TYPE_REQUIRED);
  }
}

export const bountyService = {
  /**
   * When each bounty is funded ('at_post' or 'at_accept'), for a list of the
   * viewer's own bounties. The list reads use FEED_SAFE_BOUNTY_COLUMNS, which
   * leave funding out; My Jobs needs it to tell a poster the money truth
   * ("You only pay when you choose" vs "already held"). Best effort: an id
   * that couldn't be read is simply missing from the map.
   */
  async getFundingModes(bountyIds: (string | number)[]): Promise<Map<string, 'at_post' | 'at_accept'>> {
    const modes = new Map<string, 'at_post' | 'at_accept'>();
    const ids = Array.from(new Set(bountyIds.map(String))).filter(Boolean);
    if (!isSupabaseConfigured || ids.length === 0) return modes;
    try {
      const { data, error } = await supabase.from('bounties').select('id, funding_mode').in('id', ids);
      if (error) throw error;
      for (const row of (data ?? []) as { id: string | number; funding_mode?: string | null }[]) {
        if (row.funding_mode === 'at_post' || row.funding_mode === 'at_accept') modes.set(String(row.id), row.funding_mode);
      }
    } catch (error) {
      logger.warning('Could not load bounty funding modes', { error, count: ids.length });
    }
    return modes;
  },

  /**
   * Attach poster username/avatar (from `public_profiles`) to rows the caller
   * already has — one query, versus getById's row read plus profile read.
   * Never throws: on failure the rows come back unchanged.
   */
  async attachPosterProfiles<T extends { poster_id?: string | null }>(rows: T[]): Promise<T[]> {
    return (await attachProfilesToBounties(rows)) as T[];
  },

  /**
   * The given bounties as the database has them now, in the feed's columns and
   * any status. Poster names are not attached. Ids that are gone, or that the
   * caller may not see, are missing from the result; a failed read throws.
   */
  async getRowsByIds(ids: readonly (string | number)[]): Promise<Bounty[]> {
    if (ids.length === 0 || !isSupabaseConfigured) return [];
    const { data, error } = await supabase
      .from('bounties')
      .select(FEED_SAFE_BOUNTY_COLUMNS)
      .in('id', ids.map(String));
    if (error) throw error;
    return ((data ?? []) as any[]).map(row => ({
      ...row,
      poster_id: row.poster_id ?? row.user_id,
      user_id: row.user_id ?? row.poster_id,
      // The stored copy, which is often only a placeholder.
      username: usableName(row.username) ?? undefined,
    })) as Bounty[];
  },

  /**
   * Get a bounty by ID.
   *
   * Resolves null when there is no such bounty, when it is hidden by RLS, or
   * when it is status 'deleted' (unless `includeDeleted`).
   * By default a failed read also resolves null; pass `throwOnError` to have
   * it rethrown instead, so a screen can tell "this bounty is gone" from
   * "we couldn't load it" and offer a retry rather than a dead end.
   */
  async getById(
    id: number | string,
    opts?: { throwOnError?: boolean; includeDeleted?: boolean }
  ): Promise<Bounty | null> {
    try {
      // Prefer Supabase when configured; Supabase can match UUID or numeric ids depending on schema
      if (isSupabaseConfigured) {
        // No `profiles` embed here — see the comment in `getAll`. The base
        // table is self-only under RLS, so the embed returned a null poster for
        // every bounty the caller didn't post. Enrich via `public_profiles`.
        // maybeSingle(): a removed or RLS-hidden bounty resolves to
        // { data: null, error: null }, which is the only "not found" here;
        // an error is a failed read (null by default, thrown on throwOnError).
        const { data, error } = await supabase
          .from('bounties')
          .select('*')
          .eq('id', id as any)
          .maybeSingle();

        if (error) {
          logger.error('Supabase getById error', { error });
          // The PostgREST error itself (code/details), not a re-wrapped
          // message, so a throwOnError caller can classify it.
          throw error;
        }

        // A deleted bounty keeps its row (OPS-08) but is gone for the app: a
        // deep link, notification or stale screen gets "not found", exactly
        // as when the row was erased. The admin console opts in.
        if (data && (data as any).status === 'deleted' && !opts?.includeDeleted) {
          return null;
        }

        if (data) {
          const normalizedRaw = {
            ...data,
            poster_id: (data as any).poster_id ?? (data as any).user_id,
            user_id: (data as any).user_id ?? (data as any).poster_id,
          };
          const withProfile = await attachProfilesToBounties([normalizedRaw]);
          const item = (withProfile[0] as any) ?? null;
          if (!item) return null;
          return {
            ...item,
            poster_id: item.poster_id ?? item.user_id,
            user_id: item.user_id ?? item.poster_id,
            profiles: undefined,
          } as Bounty;
        }
        return null;
      }

      const API_URL = `${getApiBaseUrl()}/api/bounties/${encodeURIComponent(String(id))}`;
      const response = await fetch(API_URL, {
        headers: {
          'Content-Type': 'application/json',
        },
      });

      if (!response.ok) {
        if (response.status === 404) {
          logger.warning('Bounty not found', { id });
          return null;
        }
        throw new Error(`Failed to fetch bounty: ${response.statusText}`);
      }
      return await response.json();
    } catch (err) {
      if (opts?.throwOnError) throw err;
      logger.error('Error fetching bounty by ID', { id, error: err });
      return null;
    }
  },

  /**
   * Add an attachment to a bounty's attachments_json (persist via Supabase or API fallback)
   */
  async addAttachmentToBounty(bountyId: number | string, attachment: any): Promise<boolean> {
    try {
      // Fetch existing bounty so we can merge attachments
      const existing = await this.getById(bountyId);
      const rawExisting = (existing as any)?.attachments_json;
      let current: any[] = [];
      try {
        if (!rawExisting) {
          current = [];
        } else if (typeof rawExisting === 'string') {
          current = JSON.parse(rawExisting);
        } else if (Array.isArray(rawExisting)) {
          current = rawExisting;
        } else if (rawExisting && typeof rawExisting === 'object') {
          // Defensive: if DB returned an object, attempt to coerce to array
          current = Array.isArray(rawExisting as any) ? (rawExisting as any) : [];
        } else {
          current = [];
        }
      } catch (e) {
        // On parse errors, fall back to empty array to avoid blocking upload
        current = [];
      }

      current.push(attachment);

      const payload = { attachments_json: JSON.stringify(current) };

      // Persist
      if (isSupabaseConfigured) {
        try {
          const { data, error } = await supabase
            .from('bounties')
            .update(payload)
            .eq('id', bountyId)
            .select();

          if (error) {
            // Log and attempt API relay fallback (service role) for environments
            // where client cannot update rows due to RLS or missing permissions.
            logger.error('Failed to update bounty attachments via Supabase', { error });
            // Attempt relay to backend API to persist using service credentials
            try {
              const API_URL = `${getApiBaseUrl()}/api/bounties/${encodeURIComponent(String(bountyId))}`;
              const res = await fetch(API_URL, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
              });
              if (!res.ok) {
                const text = await res.text();
                logger.error(
                  'Failed to update bounty attachments via API fallback after Supabase error',
                  { status: res.status, body: text }
                );
                return false;
              }
              return true;
            } catch (apiErr) {
              logger.error('Error calling API to update bounty attachments after Supabase error', {
                error: (apiErr as any)?.message,
              });
              return false;
            }
          }
          return true;
        } catch (e) {
          logger.error('Unexpected error updating bounty attachments via Supabase', {
            error: (e as any)?.message,
          });
          // Try API fallback once more
          try {
            const API_URL = `${getApiBaseUrl()}/api/bounties/${encodeURIComponent(String(bountyId))}`;
            const res = await fetch(API_URL, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            });
            if (!res.ok) {
              const text = await res.text();
              logger.error(
                'Failed to update bounty attachments via API fallback after unexpected Supabase error',
                { status: res.status, body: text }
              );
              return false;
            }
            return true;
          } catch (apiErr) {
            logger.error(
              'Error calling API to update bounty attachments after unexpected Supabase error',
              { error: (apiErr as any)?.message }
            );
            return false;
          }
        }
      }

      // API fallback when not using Supabase client
      try {
        const API_URL = `${getApiBaseUrl()}/api/bounties/${encodeURIComponent(String(bountyId))}`;
        const res = await fetch(API_URL, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!res.ok) {
          const text = await res.text();
          logger.error('Failed to update bounty attachments via API', {
            status: res.status,
            body: text,
          });
          return false;
        }
        return true;
      } catch (apiErr) {
        logger.error('Error calling API to update bounty attachments', {
          error: (apiErr as any)?.message,
        });
        return false;
      }
    } catch (err) {
      logger.error('addAttachmentToBounty error', { error: (err as any)?.message });
      return false;
    }
  },

  /**
   * Search open bounties by text (title / description). Returns an empty list on failure instead of throwing.
   * Server-side filtered to reduce bandwidth; falls back progressively.
   */
  async search(query: string, options?: { limit?: number; offset?: number }): Promise<Bounty[]> {
    const q = query.trim();
    if (!q) return [];
    try {
      if (isSupabaseConfigured) {
        // Prefer full text search if a tsvector column exists; otherwise fallback to ilike OR combination.
        // We'll attempt using ilike on both title & description for broad match.
        const limit = options?.limit ?? 20;
        const offset = options?.offset ?? 0;
        // Escape ILIKE wildcards so user input like "50%" or "a_b" doesn't create
        // unintended SQL pattern matches. Values embedded inside PostgREST
        // textual filters (e.g. `.or(...)`) must be quoted if they contain
        // commas/parentheses; build a quoted pattern for that case.
        const qEscaped = escapeIlike(q);
        const qPattern = `%${qEscaped}%`;
        const qQuoted = quotePostgrestValue(qPattern);
        // No `profiles` embed — the base table is self-only under RLS, so the
        // embed yields a null poster for every result the caller did not post.
        // Poster data is attached from `public_profiles` below.
        let sbQuery = supabase
          .from('bounties')
          .select('*')
          .eq('status', 'open')
          // Search suggestions are hunter-facing like the feed: never QA posts.
          .eq('is_test', false)
          .or(`title.ilike.${qQuoted},description.ilike.${qQuoted}`)
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1);

        const { data, error } = await sbQuery;
        if (error) {
          const msg = (error as any)?.message ?? JSON.stringify(error);
          logger.error('Supabase search error', { error, query: q });
          throw new Error(msg);
        }

        const normalized = (data || []).map((it: any) => ({
          ...it,
          poster_id: it.poster_id ?? it.user_id,
          user_id: it.user_id ?? it.poster_id,
        }));
        const merged = await attachProfilesToBounties(normalized);
        const bounties = (merged || []).map((i: any) => ({ ...i, profiles: undefined }));

        return bounties as Bounty[];
      }

      // API fallback: if backend supports /api/bounties?search=...
      try {
        const params = new URLSearchParams();
        params.append('status', 'open');
        params.append('search', q);
        if (options?.limit != null) params.append('limit', String(options.limit));
        if (options?.offset != null) params.append('offset', String(options.offset));
        const response = await fetch(`${getApiBaseUrl()}/api/bounties?${params.toString()}`);
        if (!response.ok) throw new Error(`Search API failed: ${response.status}`);
        const json = await response.json();
        return Array.isArray(json) ? (json as Bounty[]) : [];
      } catch (apiErr) {
        logOnce('bounties:searchApi', 'warn', 'Search API fallback failed', {
          message: (apiErr as any)?.message,
        });
      }
    } catch (err) {
      logOnce('bounties:search', 'warn', 'Search failed (returning empty)', {
        query,
        error: (err as any)?.message,
      });
    }
    return [];
  },

  /**
   * Advanced search with filtering and sorting
   */
  async searchWithFilters(filters: {
    keywords?: string;
    location?: string;
    minAmount?: number;
    maxAmount?: number;
    status?: string[];
    workType?: 'online' | 'in_person';
    isForHonor?: boolean;
    skills?: string[];
    sortBy?: 'date_desc' | 'date_asc' | 'amount_desc' | 'amount_asc' | 'distance_asc';
    limit?: number;
    offset?: number;
    /** Internal accounts only, opt-in — see hooks/useShowTestBounties.ts. */
    includeTest?: boolean;
  }, opts?: {
    /**
     * Rethrow instead of resolving `[]`, so the search screen can tell "no
     * matches" from "the search failed" (and not offer to post the query).
     */
    throwOnError?: boolean;
  }): Promise<Bounty[]> {
    try {
      if (isSupabaseConfigured) {
        const limit = filters.limit ?? 20;
        const offset = filters.offset ?? 0;

        // No `profiles` embed — see `search()`. Poster data is attached from
        // `public_profiles` after the rows come back.
        let query = supabase.from('bounties').select(FEED_SAFE_BOUNTY_COLUMNS);

        // Apply filters
        if (filters.status && filters.status.length > 0) {
          query = query.in('status', filters.status);
        } else {
          // No explicit selection: restrict to browsable statuses rather than
          // `!= archived`, which also leaked `cancelled` / `deleted` rows.
          query = query.in('status', BROWSABLE_BOUNTY_STATUSES);
        }

        if (!filters.includeTest) {
          query = query.eq('is_test', false);
        }

        if (filters.keywords) {
          const kw = escapeIlike(filters.keywords);
          const kwPattern = `%${kw}%`;
          const kwQuoted = quotePostgrestValue(kwPattern);
          query = query.or(`title.ilike.${kwQuoted},description.ilike.${kwQuoted}`);
        }

        if (filters.location) {
          query = query.ilike('location', `%${escapeIlike(filters.location)}%`);
        }

        if (filters.minAmount !== undefined) {
          query = query.gte('amount', filters.minAmount);
        }

        if (filters.maxAmount !== undefined) {
          query = query.lte('amount', filters.maxAmount);
        }

        if (filters.workType) {
          query = query.eq('work_type', filters.workType);
        }

        if (filters.isForHonor !== undefined) {
          query = query.eq('is_for_honor', filters.isForHonor);
        }

        if (filters.skills && filters.skills.length > 0) {
          // Search in skills_required field — escape each skill to prevent wildcard
          // injection and quote the resulting pattern so PostgREST does not split
          // on commas that may appear inside a skill string.
          query = query.or(
            filters.skills
              .map(s => `skills_required.ilike.${quotePostgrestValue(`%${escapeIlike(s)}%`)}`)
              .join(',')
          );
        }

        // Apply sorting
        switch (filters.sortBy) {
          case 'date_desc':
            query = query.order('created_at', { ascending: false });
            break;
          case 'date_asc':
            query = query.order('created_at', { ascending: true });
            break;
          case 'amount_desc':
            query = query.order('amount', { ascending: false });
            break;
          case 'amount_asc':
            query = query.order('amount', { ascending: true });
            break;
          default:
            query = query.order('created_at', { ascending: false });
        }

        query = query.range(offset, offset + limit - 1);

        const { data, error } = await query;

        if (error) {
          const msg = (error as any)?.message ?? JSON.stringify(error);
          logger.error('Supabase searchWithFilters error', { error, filters });
          if (/Could not find a relationship between 'bounties' and 'profiles'/.test(msg)) {
            // Try without join
            let queryNoJoin = supabase.from('bounties').select(FEED_SAFE_BOUNTY_COLUMNS);

            if (filters.status && filters.status.length > 0) {
              queryNoJoin = queryNoJoin.in('status', filters.status);
            } else {
              queryNoJoin = queryNoJoin.in('status', BROWSABLE_BOUNTY_STATUSES);
            }

            if (!filters.includeTest) {
              queryNoJoin = queryNoJoin.eq('is_test', false);
            }

            if (filters.keywords) {
              const kw = escapeIlike(filters.keywords);
              const kwPattern = `%${kw}%`;
              const kwQuoted = quotePostgrestValue(kwPattern);
              queryNoJoin = queryNoJoin.or(`title.ilike.${kwQuoted},description.ilike.${kwQuoted}`);
            }

            // Apply other filters...
            if (filters.location) {
              queryNoJoin = queryNoJoin.ilike('location', `%${escapeIlike(filters.location)}%`);
            }

            if (filters.minAmount !== undefined) {
              queryNoJoin = queryNoJoin.gte('amount', filters.minAmount);
            }

            if (filters.maxAmount !== undefined) {
              queryNoJoin = queryNoJoin.lte('amount', filters.maxAmount);
            }

            if (filters.workType) {
              queryNoJoin = queryNoJoin.eq('work_type', filters.workType);
            }

            if (filters.isForHonor !== undefined) {
              queryNoJoin = queryNoJoin.eq('is_for_honor', filters.isForHonor);
            }

            // Apply sorting
            switch (filters.sortBy) {
              case 'date_desc':
                queryNoJoin = queryNoJoin.order('created_at', { ascending: false });
                break;
              case 'date_asc':
                queryNoJoin = queryNoJoin.order('created_at', { ascending: true });
                break;
              case 'amount_desc':
                queryNoJoin = queryNoJoin.order('amount', { ascending: false });
                break;
              case 'amount_asc':
                queryNoJoin = queryNoJoin.order('amount', { ascending: true });
                break;
              default:
                queryNoJoin = queryNoJoin.order('created_at', { ascending: false });
            }

            queryNoJoin = queryNoJoin.range(offset, offset + limit - 1);

            const { data: dataNoJoin, error: rawErr } = await queryNoJoin;
            if (rawErr) throw new Error((rawErr as any)?.message ?? JSON.stringify(rawErr));
            const normalized = (dataNoJoin || []).map((it: any) => ({
              ...it,
              poster_id: it.poster_id ?? it.user_id,
              user_id: it.user_id ?? it.poster_id,
            }));
            const merged = await attachProfilesToBounties(normalized);
            return (merged || []).map((i: any) => ({ ...i, profiles: undefined })) as Bounty[];
          }
          throw new Error(msg);
        }

        const normalizedRows = (data || []).map((item: any) => ({
          ...item,
          poster_id: item.poster_id ?? item.user_id,
          user_id: item.user_id ?? item.poster_id,
        }));
        const mergedRows = await attachProfilesToBounties(normalizedRows);
        return (mergedRows || []).map((i: any) => ({ ...i, profiles: undefined })) as Bounty[];
      }

      // API fallback - construct query parameters
      const params = new URLSearchParams();
      if (filters.keywords) params.append('search', filters.keywords);
      if (filters.location) params.append('location', filters.location);
      if (filters.minAmount !== undefined) params.append('minAmount', String(filters.minAmount));
      if (filters.maxAmount !== undefined) params.append('maxAmount', String(filters.maxAmount));
      if (filters.workType) params.append('workType', filters.workType);
      if (filters.isForHonor !== undefined) params.append('isForHonor', String(filters.isForHonor));
      if (filters.sortBy) params.append('sortBy', filters.sortBy);
      if (filters.limit) params.append('limit', String(filters.limit));
      if (filters.offset) params.append('offset', String(filters.offset));

      const response = await fetch(`${getApiBaseUrl()}/api/bounties/search?${params.toString()}`);
      if (!response.ok) throw new Error(`Search API failed: ${response.status}`);
      const json = await response.json();
      return Array.isArray(json) ? (json as Bounty[]) : [];
    } catch (err) {
      logger.error('searchWithFilters failed', { filters, error: (err as any)?.message });
      if (opts?.throwOnError) throw err;
      return [];
    }
  },

  /**
   * Count open bounties matching the given filters, server-side.
   *
   * Powers the feed's "N active" badge with a stable, accurate total instead of
   * the paginated loaded-count (which grew as the user scrolled). Uses a
   * head/count query so it never transfers rows. Returns null when Supabase
   * isn't configured or the count fails, so callers can fall back gracefully.
   *
   * Note: this counts every OPEN bounty in the category — it does not subtract
   * the deadline-passed / already-applied bounties the feed hides client-side,
   * so it reflects "open bounties that exist", which is what the badge means.
   */
  async getOpenCount(options?: {
    category?: string;
    workType?: 'online' | 'in_person';
    /** Internal accounts only, opt-in — see hooks/useShowTestBounties.ts. */
    includeTest?: boolean;
  }): Promise<number | null> {
    try {
      if (!isSupabaseConfigured) return null;
      let query: any = supabase
        .from('bounties')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'open');
      if (!options?.includeTest) query = query.eq('is_test', false);
      const category = options?.category;
      if (category && category !== 'all' && category !== 'everything') {
        query = query.eq('category', category);
      }
      if (options?.workType) query = query.eq('work_type', options.workType);
      const { count, error } = await query;
      if (error) {
        logger.warning('Supabase getOpenCount error', { error, options });
        return null;
      }
      return count == null ? null : count;
    } catch (err) {
      logger.warning('getOpenCount failed', { error: (err as any)?.message, options });
      return null;
    }
  },

  /**
   * Get all bounties
   */
  async getAll(options?: {
    status?: string;
    userId?: string;
    workType?: 'online' | 'in_person';
    limit?: number;
    offset?: number;
    includeArchived?: boolean;
    /**
     * Explicit status allowlist — takes precedence over includeArchived.
     * Use this whenever the caller needs to guarantee removed/cancelled
     * bounties never leak in (e.g. a profile's "Bounties Posted" history):
     * includeArchived alone only ever excludes 'archived', not 'deleted'
     * (the status an admin-removed bounty gets — see
     * 20260829120000_bounty_moderation_queue.sql), 'cancelled', or
     * 'cancellation_requested'.
     */
    statuses?: string[];
    /**
     * Internal accounts only, opt-in (hooks/useShowTestBounties.ts). Ignored
     * (test bounties always included) when `userId` is set — that path is a
     * poster looking at their own bounties, who should see their own test
     * ones regardless of this flag.
     */
    includeTest?: boolean;
    /**
     * Rethrow fetch failures instead of resolving `[]`. For callers that keep
     * last-known state on failure and so must tell "none" from "couldn't load".
     */
    throwOnError?: boolean;
  }): Promise<Bounty[]> {
    try {
      // Prefer Supabase when configured
      if (isSupabaseConfigured) {
        // Deliberately NOT a PostgREST embed of `profiles`. That embed resolves
        // through the base table, whose SELECT RLS is now self-only
        // (`auth.uid() = id`), so an `!inner` embed silently filtered the feed
        // down to the caller's own bounties and a non-inner embed returned a
        // null profile for every other poster. Fetch bounties on their own and
        // enrich from the `public_profiles` view instead.
        // Deterministic ordering for stable offset pagination. Ordering by
        // created_at alone lets rows with identical timestamps (or rows shifted
        // by concurrent inserts) land in different positions across page
        // fetches, so an offset page could skip or repeat a bounty — which made
        // the feed's visible count vary between loads. The `id` tiebreaker gives
        // every row a unique, stable sort position so paging covers the set
        // exactly once.
        let query: any = supabase
          .from('bounties')
          .select(FEED_SAFE_BOUNTY_COLUMNS)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false });

        if (options?.status) query = query.eq('status', options.status);
        if (options?.userId) query = query.eq('poster_id', options.userId);
        if (options?.workType) query = query.eq('work_type', options.workType);
        if (options?.statuses && options.statuses.length > 0) {
          query = query.in('status', options.statuses);
        } else if (!options?.includeArchived && options?.status !== 'archived') {
          // Asking for status 'archived' is asking for archived rows. Adding
          // "not archived" on top matched nothing, so History never had any.
          query = query.neq('status', 'archived');
        }
        if (!options?.userId && !options?.includeTest) {
          query = query.eq('is_test', false);
        }

        const limit = options?.limit ?? 20;
        const offset = options?.offset ?? 0;
        query = query.range(offset, offset + limit - 1);

        const { data, error } = await query;
        if (error) {
          const msg = (error as any)?.message ?? JSON.stringify(error);
          logger.error('Supabase getAll error', { error, options });
          throw new Error(msg);
        }

        const normalized = (data || []).map((it: any) => ({
          ...it,
          poster_id: it.poster_id ?? it.user_id,
          user_id: it.user_id ?? it.poster_id,
        }));

        const merged = await attachProfilesToBounties(normalized, {
          throwOnError: options?.throwOnError,
        });

        // Preserves the old `!inner` semantic: a bounty whose poster profile no
        // longer exists (deleted account) drops out of the feed rather than
        // rendering with a blank poster.
        return (merged || [])
          .filter((i: any) => i.username != null)
          .map((i: any) => ({ ...i, profiles: undefined })) as Bounty[];
      }

      const API_URL = `${getApiBaseUrl()}/api/bounties`;
      const params = new URLSearchParams();

      if (options?.status) params.append('status', options.status);
      if (options?.userId) params.append('user_id', options.userId);
      if (options?.workType) params.append('work_type', options.workType);
      if (options?.limit != null) params.append('limit', String(options.limit));
      if (options?.offset != null) params.append('offset', String(options.offset));
      if (options?.limit != null && options?.offset != null) {
        params.append('page', String(Math.floor(options.offset / options.limit) + 1));
      }
      // archived filtering handled client-side if API doesn't support it

      const response = await fetch(`${API_URL}?${params.toString()}`);
      if (!response.ok) {
        throw new Error(`Failed to fetch bounties: ${response.statusText}`);
      }
      const json = await response.json();
      let list = Array.isArray(json)
        ? (json as Bounty[])
        : (Array.isArray(json?.data) ? json.data : Array.isArray(json?.bounties) ? json.bounties : []) as Bounty[];
      // The REST API takes no status allowlist, so apply it here the same way
      // the Supabase path does server-side.
      if (options?.statuses && options.statuses.length > 0) {
        const allowed = new Set(options.statuses);
        list = list.filter(b => allowed.has(b.status));
      } else if (!options?.includeArchived && options?.status !== 'archived') {
        list = list.filter(b => b.status !== 'archived');
      }
      if (!json?.meta && !json?.pagination && (options?.limit != null || options?.offset != null)) {
        const start = options?.offset ?? 0;
        const end = options?.limit != null ? start + options.limit : undefined;
        list = list.slice(start, end);
      }
      return list;
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error fetching bounties');
      // Heuristics for network issues
      const isNetworkError =
        error.message.includes('Network') ||
        error.message.includes('fetch') ||
        !(error as any).status;
      logOnce('bounties:getAll', 'error', 'Error fetching bounties (showing once until reload)', {
        options,
        error: { message: error.message, stack: error.stack },
        apiBase: getApiBaseUrl(),
        hint: isNetworkError
          ? 'Check that the API server is running and device can reach the host (if on physical device, replace localhost with your machine LAN IP).'
          : undefined,
      });
      if (options?.throwOnError) throw error;
      return [];
    }
  },

  /**
   * Create a new bounty with offline support.
   * Includes spam prevention via rate limiting (max 10/day). Idempotent retry
   * protection (handling double-tap / network-retry races where the insert
   * succeeded but the response was lost on the client) is implemented in the
   * wrapper at app/services/bountyService.ts so it can return a `created` flag
   * to callers (preventing double-funded escrow) and atomically de-duplicate
   * concurrent submissions for the same draft.
   */
  async create(bounty: Omit<Bounty, 'id' | 'created_at'>): Promise<Bounty | null> {
    try {
      if (bounty.requirements_payload !== undefined) {
        validateRequirements(bounty.requirements_payload);
        if (!isSupabaseConfigured) throw new Error(CAPABILITY_UNAVAILABLE);
      }
      // Title validation guard — reject empty or too-short titles before any DB work
      const titleError = validateTitle(bounty.title);
      if (titleError) {
        throw new Error(titleError);
      }

      const contactInfoError = validateContactInfo(bounty.title, bounty.description);
      if (contactInfoError) {
        throw new Error(contactInfoError);
      }

      // Before the offline queue too, so a bad payload is never queued.
      assertWorkType(bounty);

      // Spam prevention: rate limiting - max 10 bounties per day
      const posterId = (bounty as any).poster_id || (bounty as any).user_id;
      if (posterId && isSupabaseConfigured) {
        try {
          const oneDayAgo = new Date();
          oneDayAgo.setDate(oneDayAgo.getDate() - 1);

          const { count, error: countError } = await supabase
            .from('bounties')
            .select('*', { count: 'exact', head: true })
            .eq('poster_id', posterId)
            // Deleted bounties didn't count while deletes erased the row.
            .neq('status', 'deleted')
            .gte('created_at', oneDayAgo.toISOString());

          if (!countError && count !== null && count >= DAILY_BOUNTY_LIMIT) {
            logger.warning('Rate limit exceeded for bounty creation', { posterId, count });
            throw new Error(
              `Rate limit exceeded: You can only create ${DAILY_BOUNTY_LIMIT} bounties per day. Please try again tomorrow.`
            );
          }
        } catch (rateLimitError) {
          if (
            rateLimitError instanceof Error &&
            rateLimitError.message.includes('Rate limit exceeded')
          ) {
            throw rateLimitError;
          }
          // Log but don't block if rate limit check fails
          logger.warning('Rate limit check failed, proceeding with creation', {
            error: rateLimitError,
          });
        }
      }

      // Check network connectivity
      const netState = await NetInfo.fetch();
      const isOnline = !!netState.isConnected;

      // If offline, queue the bounty for later
      if (!isOnline) {
        // Ensure attachments_json is included on the queued payload if attachments are present
        try {
          const attachmentsFromPayload =
            (bounty as any).attachments || (bounty as any).attachments_list || [];
          const toInclude = Array.isArray(attachmentsFromPayload)
            ? attachmentsFromPayload.filter(
                (a: any) => !!a && (a.remoteUri || a.status === 'uploaded' || a.uri)
              )
            : [];
          if (
            (!(bounty as any).attachments_json || (bounty as any).attachments_json === null) &&
            toInclude.length > 0
          ) {
            (bounty as any).attachments_json = JSON.stringify(toInclude);
          }
        } catch (e) {
          // ignore
        }

        await offlineQueueService.enqueue('bounty', { bounty });

        // Return a temporary bounty object with a temp ID
        return {
          ...bounty,
          id: Date.now(), // temporary ID
          created_at: new Date().toISOString(),
          status: 'open',
        } as Bounty;
      }

      if (isSupabaseConfigured) {
        // Normalize record to prefer poster_id and avoid sending legacy user_id column
        const normalized = Object.assign({}, bounty) as any;

        // Ensure attachments_json is populated if attachments were provided as an array
        try {
          const attachmentsFromPayload =
            (bounty as any).attachments || (bounty as any).attachments_list || [];
          // Also accept attachments that have a remoteUri even if status is not strictly 'uploaded'
          const toInclude = Array.isArray(attachmentsFromPayload)
            ? attachmentsFromPayload.filter(
                (a: any) => !!a && (a.remoteUri || a.status === 'uploaded' || a.uri)
              )
            : [];
          if (
            (!normalized.attachments_json || normalized.attachments_json === null) &&
            toInclude.length > 0
          ) {
            normalized.attachments_json = JSON.stringify(toInclude);
          }
        } catch (e) {
          // ignore and continue
        }
        // Ensure both legacy (`user_id`) and modern (`poster_id`) id fields are populated
        // This covers deployments with either schema and prevents NOT NULL insertion errors.
        const idVal = normalized.poster_id || normalized.user_id || undefined;
        if (idVal) {
          normalized.poster_id = idVal;
          normalized.user_id = idVal;
        }

        // Attempt to fetch poster's username from profiles so we can satisfy NOT NULL
        // constraints on the Supabase/Postgres side. If this fails, fall back to a
        // default username to avoid insertion errors.
        try {
          if (normalized.poster_id) {
            const { data: profData, error: profErr } = await supabase
              .from('profiles')
              .select('username')
              .eq('id', normalized.poster_id)
              .maybeSingle();

            if (!profErr && profData && profData.username) {
              normalized.username = profData.username;
            } else {
              const compactSource = normalized.poster_id ? '' + normalized.poster_id : '';
              const compact = compactSource.replace(/-/g, '').slice(0, 8) || 'unknown';
              normalized.username = normalized.username || `@user_${compact}`;
            }
          } else {
            const compactSource = normalized.poster_id ? '' + normalized.poster_id : '';
            const compact = compactSource.replace(/-/g, '').slice(0, 8) || 'unknown';
            normalized.username = normalized.username || `@user_${compact}`;
          }
        } catch (e) {
          normalized.username = normalized.username || '@Jon_Doe';
        }

        // Try direct Supabase insert first (works if RLS permits anon/session)
        const { data, error } = await supabase
          .from('bounties')
          .insert(normalized as any)
          .select('*')
          .single();

        if (!error) {
          return (data as unknown as Bounty) ?? null;
        }
        if (bounty.requirements_payload !== undefined) throw requirementsError(error);
        // If direct insert failed, decide whether to fallback to relay or bubble up
        {
          const msg = typeof error.message === 'string' ? error.message : String(error);
          // Fallback to relay for RLS/permission errors; otherwise rethrow
          const isPolicy = /row level security|RLS|permission denied|not authorized/i.test(msg);
          if (!isPolicy) {
            let hint: string | undefined;
            if (/violates foreign key|foreign key constraint/i.test(msg)) {
              hint =
                'Foreign key constraint failed. Ensure user_id references an existing profiles row, or adjust FK/policies.';
            }
            const rich = hint ? `${msg}\n\nHint: ${hint}` : msg;
            throw new Error(rich);
          }
        }

        // No session (or direct insert failed before), use server relay (service role) to insert into Supabase
        try {
          const relayResp = await fetch(`${getApiBaseUrl()}/api/supabase/bounties`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(
              Object.assign({}, normalized, {
                // Defaults to reduce DB constraint issues
                status: (normalized as any).status || 'open',
                timeline: (normalized as any).timeline ?? '',
                skills_required: (normalized as any).skills_required ?? '',
                work_type: normalized.work_type,
              })
            ),
          });
          if (!relayResp.ok) {
            const text = await relayResp.text();
            throw new Error(`Relay insert failed: ${text}`);
          }
          const json = await relayResp.json();
          return json as Bounty;
        } catch (e: any) {
          const msg = e?.message || String(e);
          if (/Network request failed|timed out|TypeError/i.test(msg)) {
            const hint = `Device could not reach API at ${getApiBaseUrl()}. If on a physical device, ensure both are on the same Wi‑Fi and Windows firewall allows inbound on port 3001. Alternatively set EXPO_PUBLIC_API_BASE_URL to your machine LAN IP (e.g., http://192.168.x.x:3001).`;
            throw new Error(`${msg}\n\nHint: ${hint}`);
          }
          throw e;
        }
      }

      const API_URL = `${getApiBaseUrl()}/api/bounties`;
      const response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bounty),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to create bounty: ${errorText}`);
      }

      return await response.json();
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logOnce('bounties:create', 'error', 'Error creating bounty (showing once until reload)', {
        bounty,
        error: { message: error.message, stack: error.stack },
      });
      // A suspended/banned poster hits this via the bounties INSERT RLS
      // policy (see 20260726000000_enforce_account_status.sql) -- surface
      // the specific copy instead of a raw RLS error message.
      const accountStatusError = getAccountStatusErrorMessage(error);
      if (accountStatusError) {
        throw new Error(accountStatusError.message);
      }
      // Re-throw so callers can present actionable messages to the user
      throw error;
    }
  },

  /**
   * Update a bounty.
   *
   * Throws a BountyUpdateError on every failure, whose message is a plain
   * sentence saying why (lib/services/bounty-update-error.ts) — never a raw
   * PostgREST string, and never a silent null (SBA-10). Callers show
   * `err.message`.
   */
  async update(
    id: any,
    updates: Partial<Omit<Bounty, 'id' | 'created_at'>>
  ): Promise<Bounty> {
    try {
      if (updates.requirements_payload !== undefined) {
        validateRequirements(updates.requirements_payload);
        if (!isSupabaseConfigured) throw new Error(CAPABILITY_UNAVAILABLE);
      }
      // Defensive: ensure id is present and not null/undefined/empty
      if (id === null || id === undefined || id === '') {
        logger.error('bounties:update called with invalid id', { id, updates });
        throw new BountyUpdateError(
          "This bounty couldn't be identified. Go back and open it again.",
          null,
          'Invalid bounty id provided to bountyService.update'
        );
      }
      if (isSupabaseConfigured) {
        const { data, error } = await supabase
          .from('bounties')
          .update(updates as any)
          .eq('id', id)
          .select('*')
          .single();

        if (error) throw error;
        if (!data) throw { code: 'PGRST116', message: 'update returned no row' };
        return data as unknown as Bounty;
      }

      // If the code reaches here, we're in API mode and didn't use Supabase
      // Fall through to API creation path handled above

      const API_URL = `${getApiBaseUrl()}/api/bounties/${encodeURIComponent(String(id))}`;
      const response = await fetch(API_URL, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(updates),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to update bounty: ${errorText}`);
      }

      return await response.json();
    } catch (err) {
      // Build a rich error object for logging (handle plain objects thrown by some libs)
      let richError: any;
      try {
        if (err instanceof Error) {
          richError = { name: err.name, message: err.message, stack: err.stack };
        } else if (err && typeof err === 'object') {
          richError = Object.assign({}, err);
        } else {
          richError = { message: String(err) };
        }
      } catch (e) {
        richError = { message: 'Failed to serialize error', raw: String(err) };
      }

      // Log to console immediately for faster visibility during debugging
      try {
        console.error('bountyService.update error', { id, updates, error: richError });
      } catch (e) {
        // ignore
      }

      logOnce('bounties:update', 'error', 'Error updating bounty (showing once until reload)', {
        id,
        updates,
        error: richError,
      });
      throw toBountyUpdateError(err, { requirements: updates.requirements_payload !== undefined });
    }
  },

  /**
   * Delete a bounty: the poster's "delete" (and the rollback of a publish
   * whose payment failed). Resolves true only when the bounty is now
   * status 'deleted'. Never throws.
   */
  async delete(id: string | number): Promise<boolean> {
    return (await bountyService.deleteWithOutcome(id)) === 'deleted';
  },

  /**
   * Soft delete (OPS-08): the row is kept with status 'deleted', and the
   * server stamps deleted_at, closes pending offers and tells each helper
   * (20261211170000 / 170100). Nothing sends a DELETE any more: the server
   * refuses one from a client with 23503.
   *
   * 'money_held': the server refused because money is held on the job
   * (SQLSTATE 55000). The poster has to cancel instead, which is the path
   * that returns money. Deleting never refunds anything.
   */
  async deleteWithOutcome(id: string | number): Promise<BountyDeleteOutcome> {
    try {
      if (isSupabaseConfigured) {
        // RLS filters an UPDATE the caller may not make instead of rejecting
        // it, so an empty result is a refusal, not a success.
        const { data, error } = await supabase
          .from('bounties')
          .update({ status: 'deleted' })
          .eq('id', id)
          .select('id');
        if (error) {
          if ((error as { code?: string }).code === BOUNTY_DELETE_MONEY_HELD_CODE) return 'money_held';
          throw error;
        }
        if (!data || data.length === 0) {
          throw new Error('bounty_delete_matched_no_rows');
        }
      } else {
        const API_URL = `${getApiBaseUrl()}/api/bounties/${id}`;
        const response = await fetch(API_URL, {
          method: 'DELETE',
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(`Failed to delete bounty: ${errorText}`);
        }
      }

      try {
        await analyticsService.trackEvent('bounty_deleted', { bountyId: String(id) });
      } catch {
        /* analytics is best-effort */
      }
      return 'deleted';
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logOnce('bounties:delete', 'error', 'Error deleting bounty (showing once until reload)', {
        id,
        error,
      });
      return 'failed';
    }
  },

  /**
   * Update a bounty's status with WebSocket notification
   */
  async updateStatus(id: string | number, status: BountyStatus): Promise<Bounty | null> {
    const result = await this.update(id, { status });

    if (result && status === 'deleted') {
      try {
        await analyticsService.trackEvent('bounty_deleted', { bountyId: String(result.id) });
      } catch {
        /* analytics is best-effort */
      }
    }

    // Notify via WebSocket for real-time updates
    if (result) {
      try {
        // Use lazy-loaded wsAdapter singleton
        const wsAdapter = await getWsAdapter();

        // Send status update event to all connected clients
        if (wsAdapter.isConnected()) {
          wsAdapter.send('bounty.status', {
            id: result.id,
            status: result.status,
            timestamp: new Date().toISOString(),
          });
        }
      } catch (err) {
        // Don't fail the status update if WebSocket notification fails
        logOnce('bounties:ws-error', 'warn', 'Failed to send WebSocket notification', {
          error: (err as any)?.message,
        });
      }
    }

    return result;
  },

  /**
   * Get bounties by user ID.
   * Defaults to a higher limit than getAll's own default (20) since callers
   * use this to render a user's full postings history/tabs, where silently
   * truncating at 20 would hide older bounties rather than just slow a feed.
   */
  async getByUserId(
    userId: string,
    options?: { limit?: number; offset?: number; includeArchived?: boolean; statuses?: string[]; throwOnError?: boolean }
  ): Promise<Bounty[]> {
    if (!isSupabaseConfigured && options?.statuses?.length) {
      const pages = await Promise.all(
        options.statuses.map((status) =>
          this.getAll({
            status,
            userId,
            limit: options.limit ?? 200,
            offset: options.offset ?? 0,
            throwOnError: options.throwOnError,
          })
        )
      );
      return pages.flat();
    }
    return this.getAll({
      userId,
      limit: options?.limit ?? 200,
      offset: options?.offset,
      includeArchived: options?.includeArchived,
      statuses: options?.statuses,
      throwOnError: options?.throwOnError,
    });
  },

  /**
   * Get open bounties
   */
  async getOpenBounties(): Promise<Bounty[]> {
    return this.getAll({ status: 'open' });
  },

  /**
   * Get bounties by work type (online or in_person)
   */
  async getByWorkType(workType: 'online' | 'in_person'): Promise<Bounty[]> {
    return this.getAll({ workType });
  },

  /**
   * Get in-progress bounties
   */
  async getInProgressBounties(): Promise<Bounty[]> {
    return this.getAll({ status: 'in_progress' });
  },

  /**
   * Get completed bounties
   */
  async getCompletedBounties(): Promise<Bounty[]> {
    return this.getAll({ status: 'completed' });
  },

  /**
   * Get archived bounties
   */
  async getArchivedBounties(): Promise<Bounty[]> {
    return this.getAll({ status: 'archived' });
  },

  /**
   * Process a queued bounty (called by offline queue service)
   *
   * Guards against the offline queue's retry-with-backoff wrapper creating a
   * duplicate bounty (and its escrow) when a previous attempt's insert
   * actually succeeded server-side but the client never saw the response
   * (dropped connection, app killed mid-request) — the queue item then stays
   * 'pending' and gets retried with the identical payload. Since this method
   * has no other caller (the online create() path queues through here only
   * when offline, and this is only ever invoked by the queue's own retry
   * loop), it's safe to treat "an identical bounty from this poster was
   * created moments ago" as "this is that same attempt" rather than a
   * deliberate duplicate post.
   */
  async processQueuedBounty(bounty: Omit<Bounty, 'id' | 'created_at'>): Promise<Bounty | null> {
    // Use direct create logic without offline queueing
    try {
      assertWorkType(bounty);
      if (bounty.requirements_payload !== undefined) {
        validateRequirements(bounty.requirements_payload);
        if (!isSupabaseConfigured) throw new Error(CAPABILITY_UNAVAILABLE);
      }
      if (isSupabaseConfigured) {
        const posterId = (bounty as any).poster_id || (bounty as any).user_id;
        const title = typeof (bounty as any).title === 'string' ? (bounty as any).title : undefined;
        if (posterId && title) {
          try {
            const dedupeCutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            const { data: existing } = await supabase
              .from('bounties')
              .select('*')
              .eq('poster_id', posterId)
              .eq('title', title)
              .gte('created_at', dedupeCutoff)
              .order('created_at', { ascending: false })
              .limit(1)
              .maybeSingle();
            if (existing && requirementsFingerprint((existing as Bounty).requirements_payload) ===
                requirementsFingerprint(bounty.requirements_payload)) {
              logger.warning('Skipped re-inserting queued bounty — an identical one from this poster was created within the last 10 minutes (likely a retry of an attempt whose response was lost)', {
                posterId,
                bountyId: (existing as any).id,
              });
              return existing as unknown as Bounty;
            }
          } catch (dedupeCheckError) {
            // If the dedupe check itself fails (network, RLS, etc.), fall through
            // to the normal insert rather than blocking queue processing entirely.
            logger.warning('Queued-bounty dedupe check failed, proceeding with insert', { error: dedupeCheckError });
          }
        }

        const { data, error } = await supabase
          .from('bounties')
          .insert(bounty as any)
          .select('*')
          .single();

        if (!error) {
          return (data as unknown as Bounty) ?? null;
        }
        if (bounty.requirements_payload !== undefined) throw requirementsError(error);

        // Fallback to relay for RLS/permission errors
        const msg = typeof error.message === 'string' ? error.message : String(error);
        const isPolicy = /row level security|RLS|permission denied|not authorized/i.test(msg);
        if (!isPolicy) {
          throw new Error(msg);
        }

        // Use server relay
        const relayResp = await fetch(`${getApiBaseUrl()}/api/supabase/bounties`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ...bounty,
            status: (bounty as any).status || 'open',
            timeline: (bounty as any).timeline ?? '',
            skills_required: (bounty as any).skills_required ?? '',
            work_type: bounty.work_type,
          }),
        });
        if (!relayResp.ok) {
          const text = await relayResp.text();
          throw new Error(`Relay insert failed: ${text}`);
        }
        return (await relayResp.json()) as Bounty;
      }

      // Direct API call
      const API_URL = `${getApiBaseUrl()}/api/bounties`;
      const response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bounty),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(`Failed to create bounty: ${errorText}`);
      }

      return await response.json();
    } catch (err) {
      const error = err instanceof Error ? err : new Error('Unknown error');
      logger.error('Error processing queued bounty', { bounty, error: { message: error.message } });
      throw error;
    }
  },
};
function requirementsError(error: { message?: string; code?: string }): Error {
  const message = error.message || '';
  if (message.includes('taxonomy_version_changed')) {
    return new Error('The task catalog changed. Reload and review the task requirements before saving.');
  }
  if (message.includes('requirements_frozen_after_application')) {
    return new Error('Requirements cannot change after an application or assignment.');
  }
  if (/schema cache|column .* does not exist|could not find.*column/i.test(message) ||
      ['42703', 'PGRST204', '42P01'].includes(error.code || '')) {
    return new Error(CAPABILITY_UNAVAILABLE);
  }
  return new Error(message || 'Unable to save ordinary task requirements');
}
