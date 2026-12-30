import type { BountyDraft } from 'app/hooks/useBountyDraft';
import { requirementsFingerprint, validateRequirements } from '../../lib/capabilities';
import { analyticsService } from 'lib/services/analytics-service';
import { assertWorkType, bountyService as baseBountyService } from 'lib/services/bounty-service';
import type { Bounty } from 'lib/services/database.types';
import { performanceService } from 'lib/services/performance-service';
import { offlineQueueService } from 'lib/services/offline-queue-service';
import { inferRoleFromFirstAction } from 'lib/services/role-inference-service';
import { isSupabaseConfigured, supabaseEnv } from 'lib/supabase';
import { validateTitle } from 'lib/utils/bounty-validation';
import { getCurrentUserId } from 'lib/utils/data-utils';
import { coarseRegionFromLocationText } from 'lib/utils/serviceable-region';
import { extractZipFromText } from 'lib/utils/geo';
import { BountyRollbackFailedError, QueuedBountyPendingError } from './bountyPublishErrors';

/**
 * Resolves the ZIP to store on an in-person bounty, from the bounty's own
 * address only:
 *  1. `draft.zipCode` — the postal code of the place StepWhere resolved
 *     (Places details, or the device geocoder for current location / a typed
 *     address).
 *  2. Extracted from the `location` text — covers drafts saved before
 *     StepWhere set zipCode, and a raw ZIP typed into the address field.
 *
 * Never the poster's profile ZIP: the exact-ZIP "New Bounty Near You" push
 * goes to whoever lives in this ZIP, so a job in one city stamped with the
 * poster's home ZIP notified the wrong neighbourhood. No ZIP is fine — the
 * radius match runs on the coordinates. Online bounties have no address and
 * get no ZIP.
 */
export function deriveBountyZipCode(
  draft: Pick<BountyDraft, 'zipCode' | 'workType' | 'location'>
): string | undefined {
  if (draft.workType !== 'in_person') {
    return undefined;
  }
  return extractZipFromText(draft.zipCode) ?? extractZipFromText(draft.location) ?? undefined;
}

export interface CreateBountyPayload {
  title: string;
  description: string;
  amount: number;
  is_for_honor: boolean;
  location: string;
  work_type: 'online' | 'in_person';
  category?: string;
  timeline?: string;
  skills_required?: string;
  poster_id: string;
  status: 'open';
}

/**
 * Result of createBounty(). `created` is `false` when the call was deduplicated
 * against a recent identical submission from the same poster (idempotent retry);
 * callers MUST use this flag to avoid double-funding escrow or otherwise repeating
 * side effects on retried submissions.
 */
export interface CreateBountyResult {
  bounty: Bounty;
  created: boolean;
  /**
   * True when the poster was offline and the bounty was saved to post later.
   * `bounty` is then a placeholder with a `temp-` id: nothing is live yet.
   */
  queued?: boolean;
}

/** Options for createBounty() that describe HOW to post, not WHAT to post. */
export interface CreateBountyOptions {
  /**
   * Asks the server to post this bounty unfunded and take escrow when a hunter
   * is selected instead ("post first, pay at accept").
   *
   * This is a REQUEST, not an instruction. The BEFORE INSERT trigger
   * trg_bounties_normalize_funding_mode re-decides eligibility server-side and
   * silently rewrites the column back to 'at_post' if the poster does not
   * qualify — in which case the row funds at insert exactly as it does today
   * (succeeding if the balance covers it, failing with the same "Insufficient
   * funds" error if it does not). Sending 'at_accept' can therefore never
   * produce an unfunded bounty the server did not authorise.
   */
  fundingMode?: 'at_post' | 'at_accept';
}

/**
 * Idempotency cache: maps a stable per-draft fingerprint to either an in-flight
 * create promise (so concurrent double-tap calls share a single insert) or a
 * recently completed result (so a retry started after the original succeeded
 * returns the same bounty instead of creating a duplicate).
 *
 * Scoped at module level so it survives across React re-renders for the same
 * JS runtime (single-process). Cross-device / cross-process atomic protection
 * would require a server-side idempotency key store.
 */
const IDEMPOTENCY_TTL_MS = 60_000;
const inFlightCreates = new Map<string, Promise<Bounty>>();
const recentCreates = new Map<string, { bounty: Bounty; expiresAt: number }>();
/**
 * Drafts whose bounty was created but could not be taken back down after its
 * payment step failed (deleteBounty returned false). The bounty may be live
 * and paid for, so posting the same draft again is refused for the rest of
 * this session instead of creating a second one. Not persisted: after an app
 * restart only the poster's own check (the error tells them to look) applies.
 */
const unresolvedCreates = new Map<string, string>();

/** The offline queue's own identity for a bounty: same poster, same title. */
function sameQueuedTitle(a: unknown, b: unknown): boolean {
  const norm = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');
  return !!norm(a) && norm(a) === norm(b);
}

/**
 * Keeps the poster's draft until the bounty they queued offline is actually
 * posted, then clears it (only if the saved draft is still that bounty). The
 * queue marks an item 'processing' before sending it and drops it once the
 * insert succeeded, so "gone straight after processing" is the success
 * signal; an item removed any other way leaves the draft alone. Lives for
 * this JS session only.
 */
function clearDraftWhenQueuedBountyPosts(itemId: string, posterId: string, title: string): void {
  let lastStatus: string | undefined;
  const stop = offlineQueueService.addListener(() => {
    const item = offlineQueueService.getQueue().find((i) => i.id === itemId);
    if (item) {
      lastStatus = item.status;
      return;
    }
    stop();
    if (lastStatus !== 'processing') return;
    void (async () => {
      const { readBountyDraftInProgress, clearBountyDraftForUser } = await import('app/hooks/useBountyDraft');
      const saved = await readBountyDraftInProgress(posterId);
      if (saved && sameQueuedTitle(saved.title, title)) {
        await clearBountyDraftForUser(posterId);
      }
    })().catch((error) => {
      console.error('Failed to clear the draft of a queued bounty after it posted:', error);
    });
  });
}

/**
 * Build a stable fingerprint over the full draft so different bounties get
 * different keys. Two submissions are treated as retries of each other ONLY
 * when every user-visible field matches — protects against silently returning
 * an old row when the user actually edited something (description, amount, etc.)
 * before resubmitting.
 */
function computeDraftFingerprint(posterId: string, draft: BountyDraft): string {
  const normalize = (v: unknown) =>
    typeof v === 'string' ? v.trim().toLowerCase() : v === undefined || v === null ? '' : String(v);
  const parts = [
    posterId,
    normalize(draft.title),
    normalize(draft.description),
    String(draft.isForHonor ? 0 : Number(draft.amount) || 0),
    draft.isForHonor ? '1' : '0',
    normalize(draft.workType),
    normalize(draft.location),
    normalize(draft.timeline),
    normalize(draft.skills),
    normalize(draft.category),
    requirementsFingerprint(draft.requirements),
    normalize(draft.scheduleType),
    normalize(draft.startDate),
    normalize(draft.endDate),
    normalize(draft.latestArrivalTime),
    String(draft.durationMinutes ?? ''),
    normalize(draft.conditionalEndNote),
  ];
  return parts.join('|');
}

function pruneExpiredRecent(now: number): void {
  for (const [key, entry] of recentCreates) {
    if (entry.expiresAt <= now) {
      recentCreates.delete(key);
    }
  }
}

/**
 * Exposed for tests. Clears all in-process idempotency state.
 */
export function __resetIdempotencyCacheForTests(): void {
  inFlightCreates.clear();
  recentCreates.clear();
  unresolvedCreates.clear();
}

/**
 * After a failed publish's rollback: 'gone' forgets the replay entry so a
 * retry posts afresh (replaying it would report a deleted bounty as posted);
 * 'unresolved' pins the draft to the bounty so a retry is refused.
 */
function settleCreatedBounty(id: number | string, outcome: 'gone' | 'unresolved'): void {
  for (const [fingerprint, entry] of recentCreates) {
    if (String(entry.bounty.id) !== String(id)) continue;
    recentCreates.delete(fingerprint);
    if (outcome === 'unresolved') unresolvedCreates.set(fingerprint, String(id));
  }
}

export const bountyService = {
  /**
   * Delete a bounty by ID
   * This is used for rollback when fund deduction fails after bounty creation.
   *
   * Resolves true only when the bounty is gone. Callers must check it: on
   * false the bounty may still be live. Either way the draft that created it
   * is settled here: deleted means a retry posts afresh; not deleted means a
   * retry of the same draft is refused (BountyRollbackFailedError).
   */
  async deleteBounty(id: number | string): Promise<boolean> {
    let deleted = false;
    try {
      // Bounty ids are UUID strings: pass them through unchanged. parseInt()
      // turned every one into NaN, so no rollback delete ever matched a row.
      deleted = await baseBountyService.delete(id);
    } catch (error) {
      console.error('Error deleting bounty:', error);
    }
    settleCreatedBounty(id, deleted ? 'gone' : 'unresolved');
    return deleted;
  },

  /**
   * The publish that created this bounty failed after it was created and the
   * bounty was deliberately left in place (its payment could not be undone).
   * Refuses a re-post of the same draft for the rest of the session, as a
   * failed deleteBounty does.
   */
  keepUnresolvedBounty(id: number | string): void {
    settleCreatedBounty(id, 'unresolved');
  },

  /**
   * Create a bounty from draft data.
   *
   * Returns `{ bounty, created }`. `created === false` means this call was a
   * deduplicated retry of a very recent identical submission from the same
   * poster — callers MUST NOT re-run side effects like funding escrow when
   * `created` is false (the original call already did so).
   *
   * Idempotency is keyed on a fingerprint of the full draft payload, so two
   * different bounties (even with the same title) get different keys and are
   * never collapsed. Concurrent in-process calls for the same fingerprint
   * share a single insert promise (atomic same-process dedup).
   */
  async createBounty(
    draft: BountyDraft,
    options: CreateBountyOptions = {}
  ): Promise<CreateBountyResult> {
    // Start performance measurement
    performanceService.startMeasurement('bounty_create', 'bounty_create', {
      workType: draft.workType,
      isForHonor: draft.isForHonor,
      hasAttachments: (draft.attachments?.length || 0) > 0,
    });

    try {
      if (draft.requirements !== undefined) validateRequirements(draft.requirements);
      // Title validation guard — reject empty or too-short titles before any DB work
      const titleError = validateTitle(draft.title);
      if (titleError) {
        throw new Error(titleError);
      }

      // Enforce posting to Supabase only for this guided flow
      if (!isSupabaseConfigured) {
        const reasons: string[] = []
        if (!supabaseEnv.hasUrl) reasons.push('EXPO_PUBLIC_SUPABASE_URL is missing')
        if (!supabaseEnv.hasKey) reasons.push('EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY is missing')
        if (supabaseEnv.mismatch) reasons.push('Project ref mismatch between URL and key')
        throw new Error(
          `Supabase is not configured. This action requires posting directly to Supabase.\n\n` +
          `Please set the following environment variables and restart the app:\n` +
          `- EXPO_PUBLIC_SUPABASE_URL\n- EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY\n\n` +
          (reasons.length ? `Detected issues: ${reasons.join('; ')}` : '')
        )
      }

      const posterId = getCurrentUserId();
      const zipCode = deriveBountyZipCode(draft);

      const payload: Omit<Bounty, 'id' | 'created_at'> & { attachments?: any[]; category?: string } = {
        title: draft.title,
        description: draft.description,
        amount: draft.isForHonor ? 0 : draft.amount,
        is_for_honor: draft.isForHonor,
        location: draft.workType === 'in_person' ? draft.location : '',
        zip_code: zipCode,
        latitude: draft.workType === 'in_person' ? draft.latitude ?? undefined : undefined,
        longitude: draft.workType === 'in_person' ? draft.longitude ?? undefined : undefined,
        unit: draft.workType === 'in_person' ? draft.unit || undefined : undefined,
        neighborhood: draft.workType === 'in_person' ? draft.neighborhood || undefined : undefined,
        work_type: draft.workType,
        category: draft.category || undefined,
        ...(draft.requirements !== undefined ? { requirements_payload: draft.requirements } : {}),
        trust_tier: draft.trustTier || 'standard',
        requires_id_verified: !!draft.requiresIdVerified,
        timeline: draft.timeline || '',
        skills_required: draft.skills || '',
        poster_id: posterId,
        user_id: posterId,
        status: 'open',
        // Structured schedule fields (Phase 1)
        schedule_type: draft.scheduleType,
        start_date: draft.startDate,
        end_date: draft.endDate,
        latest_arrival_time: draft.latestArrivalTime,
        duration_minutes: draft.durationMinutes,
        conditional_end_note: draft.conditionalEndNote,
        // Mark as time-sensitive when schedule is ASAP
        is_time_sensitive: draft.scheduleType === 'asap' ? true : undefined,
        // Include attachments from draft so they get persisted to attachments_json
        attachments: draft.attachments || [],
        // Only ever sent as 'at_accept' — omitted entirely otherwise so the
        // column keeps its 'at_post' default and this insert is byte-identical
        // to a pre-experiment one. See CreateBountyOptions.fundingMode for why
        // sending it is safe even from a hostile client.
        ...(options.fundingMode === 'at_accept' ? { funding_mode: 'at_accept' as const } : {}),
      };

      // E2E-20: the composer queues this payload itself when offline, past
      // baseBountyService.create's check, so check it here: a create without
      // work_type fails now, with the message, rather than after reconnect.
      assertWorkType(payload);

      // If offline, enqueue the bounty for later processing and return an optimistic temp object
      const isOnline = offlineQueueService.getOnlineStatus();

      if (!isOnline) {
        // Generate a temporary id for optimistic UI
        const tempId = `temp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        // Enqueue for background processing. A failure propagates: a bounty
        // that never reached the queue must not be reported as queued.
        const queuedItem = await offlineQueueService.enqueue('bounty', { bounty: payload, tempId });
        try {
          // Track as queued
          await analyticsService.trackEvent('bounty_queued', { hasAttachments: (draft.attachments?.length || 0) > 0 });
        } catch {
          /* analytics is best-effort */
        }
        if (posterId && queuedItem?.id) {
          clearDraftWhenQueuedBountyPosts(queuedItem.id, posterId, draft.title);
        }

        // Return a placeholder so the caller can say it's queued. Not live.
        const tempBounty = {
          ...payload,
          id: tempId,
          created_at: new Date().toISOString(),
        } as unknown as Bounty;
        return { bounty: tempBounty, created: true, queued: true };
      }

      // The same bounty saved offline and not sent yet: posting it now would
      // create it twice once the queue sends its copy. A copy that gave up
      // ('failed') is dropped, since this attempt replaces it; the queue
      // retries failed items on reconnect.
      const queuedTwin = posterId
        ? offlineQueueService.getQueueByType('bounty').find((item) => {
            const queued = (item.data as { bounty?: { poster_id?: string; user_id?: string; title?: string } })
              .bounty;
            return (
              (queued?.poster_id ?? queued?.user_id) === posterId && sameQueuedTitle(queued?.title, draft.title)
            );
          })
        : undefined;
      if (queuedTwin) {
        if (queuedTwin.status === 'failed') {
          await offlineQueueService.removeItem(queuedTwin.id);
        } else {
          void offlineQueueService.flushQueue();
          throw new QueuedBountyPendingError();
        }
      }

      // Idempotent retry protection (online path only).
      // Keyed on the full draft fingerprint — different drafts never collapse.
      const fingerprint = posterId ? computeDraftFingerprint(posterId, draft) : '';
      const now = Date.now();
      pruneExpiredRecent(now);

      if (fingerprint) {
        // 0) An earlier attempt created this bounty and could not take it back
        //    down: it may be live and paid for. Never create a second one.
        const unresolvedId = unresolvedCreates.get(fingerprint);
        if (unresolvedId) {
          throw new BountyRollbackFailedError(unresolvedId);
        }

        // 1) Same fingerprint already completed within TTL → idempotent replay.
        const cached = recentCreates.get(fingerprint);
        if (cached && cached.expiresAt > now) {
          await performanceService.endMeasurement('bounty_create', {
            success: true,
            bountyId: cached.bounty.id,
            replayed: true,
          } as any);
          return { bounty: cached.bounty, created: false };
        }

        // 2) Same fingerprint currently in flight → share the existing promise
        //    (atomic dedup of concurrent double-tap submissions in this process).
        const inFlight = inFlightCreates.get(fingerprint);
        if (inFlight) {
          const bounty = await inFlight;
          await performanceService.endMeasurement('bounty_create', {
            success: true,
            bountyId: bounty.id,
            replayed: true,
          } as any);
          return { bounty, created: false };
        }
      }

      // First-time submission for this fingerprint: register the in-flight promise
      // BEFORE awaiting so concurrent callers can join it.
      const createPromise = baseBountyService.create(payload).then((res) => {
        if (!res) {
          throw new Error('Failed to create bounty');
        }
        return res;
      });
      if (fingerprint) {
        inFlightCreates.set(fingerprint, createPromise);
      }

      let result: Bounty;
      try {
        result = await createPromise;
      } finally {
        if (fingerprint) {
          inFlightCreates.delete(fingerprint);
        }
      }

      // Cache the successful result so any subsequent retry within TTL is replayed.
      if (fingerprint) {
        recentCreates.set(fingerprint, {
          bounty: result,
          expiresAt: Date.now() + IDEMPOTENCY_TTL_MS,
        });
      }

      // Track bounty creation event
      await analyticsService.trackEvent('bounty_created', {
        bountyId: result.id,
        workType: draft.workType,
        isForHonor: draft.isForHonor,
        amount: draft.isForHonor ? 0 : draft.amount,
        hasLocation: !!draft.location,
        hasTimeline: !!draft.timeline,
        hasSkills: !!draft.skills,
        hasAttachments: (draft.attachments?.length || 0) > 0,
        attachmentCount: draft.attachments?.length || 0,
        // Metro-level only (e.g. "Baltimore, MD") — never precise coords/address.
        // Mirrors the home_region person property so supply/demand can be
        // compared per metro; see lib/utils/serviceable-region.ts. Named
        // metro_region (not `region`) to avoid colliding with the device-locale
        // `region` property already emitted by getDeviceServiceabilityContext().
        metro_region: coarseRegionFromLocationText(draft.location),
      });

      // Increment user property for bounties created
      await analyticsService.incrementUserProperty('bounties_created');

      // Fills in profiles.primary_role for a poster who reached this without
      // ever picking a role in onboarding (the 'onboarding-skip-role-
      // selection' experiment's test-arm skip path). No-op once already set —
      // fire-and-forget so it never blocks the create.
      if (posterId) {
        inferRoleFromFirstAction(posterId, 'poster').catch(() => {});
      }

      // End performance measurement
      await performanceService.endMeasurement('bounty_create', {
        success: true,
        bountyId: result.id,
      });

      return { bounty: result, created: true };
    } catch (error) {
      console.error('Error creating bounty:', error);

      // End performance measurement with error
      await performanceService.endMeasurement('bounty_create', {
        success: false,
        error: String(error),
      });

      throw error;
    }
  },

  /**
   * Apply the optional detail fields to a bounty that is ALREADY LIVE.
   *
   * The two-step posting flow publishes after title + amount, then offers the
   * remaining fields (photos/details, location, schedule) on its confirmation
   * screen. Those screens still edit a BountyDraft-shaped object, so this maps
   * that shape onto the bounty columns — deliberately mirroring createBounty's
   * payload mapping above so the two never drift.
   *
   * Only the detail fields are writable here. `amount`/`is_for_honor` are NOT:
   * escrow is funded at publish time against the published amount, so changing
   * it afterwards would desync the bounty from its escrow row.
   *
   * Adding a location here DOES notify nearby hunters: the proximity
   * dispatchers also run on the update that first gives a bounty coordinates
   * or a zip code (20260821120000_notify_nearby_when_location_added.sql).
   * That dispatch is one-shot per bounty and only for a bounty still open and
   * posted within the last 24 hours, so editing an address later never
   * re-notifies the neighbourhood.
   */
  async updateBountyDetails(
    bountyId: string | number,
    draft: BountyDraft
  ): Promise<Bounty | null> {
    // Offline publishes hand back a synthetic `temp-...` id (see createBounty)
    // — the row does not exist yet, so an update would silently match nothing.
    // Fail loudly instead, so the confirmation screen keeps the poster's edits
    // and tells them the truth rather than reporting a save that never landed.
    if (typeof bountyId === 'string' && bountyId.startsWith('temp-')) {
      throw new Error(
        "This bounty hasn't finished posting yet. Reconnect and add these details from My Jobs once it's live."
      );
    }

    const isInPerson = draft.workType === 'in_person';
    const zipCode = deriveBountyZipCode(draft);

    const updates: Partial<Omit<Bounty, 'id' | 'created_at'>> = {
      title: draft.title,
      // description is NOT NULL in the database — never send an explicit null.
      description: draft.description ?? '',
      // Mirrors createBounty: an online bounty carries no address/coordinates.
      // Use null (not undefined) so Supabase explicitly clears these columns
      // when switching from in-person to online or removing location/schedule.
      location: isInPerson ? draft.location : '',
      zip_code: isInPerson ? zipCode ?? null : null,
      latitude: isInPerson ? draft.latitude ?? null : null,
      longitude: isInPerson ? draft.longitude ?? null : null,
      unit: isInPerson ? draft.unit || null : null,
      neighborhood: isInPerson ? draft.neighborhood || null : null,
      work_type: draft.workType,
      ...(draft.requirements !== undefined ? { category: draft.category, requirements_payload: draft.requirements } : {}),
      timeline: draft.timeline || '',
      skills_required: draft.skills || '',
      schedule_type: draft.scheduleType ?? null,
      start_date: draft.startDate ?? null,
      end_date: draft.endDate ?? null,
      latest_arrival_time: draft.latestArrivalTime ?? null,
      duration_minutes: draft.durationMinutes ?? null,
      conditional_end_note: draft.conditionalEndNote ?? null,
      // MUST stay a boolean: bounties.is_time_sensitive is NOT NULL DEFAULT
      // false. createBounty gets away with `undefined` (the key is dropped
      // before it reaches PostgREST), but on an UPDATE an explicit null is
      // sent and Postgres rejects the whole statement with 23502 — which
      // silently dropped every non-ASAP detail save, photos and location
      // included, since they go out in the same payload.
      is_time_sensitive: draft.scheduleType === 'asap',
      attachments_json: JSON.stringify(draft.attachments || []),
      // Keep the legacy `attachments` jsonb column in step with
      // attachments_json — components/bountydetailmodal.tsx reads it first
      // and only falls through to attachments_json when it is empty.
      attachments: draft.attachments || [],
    } as Partial<Omit<Bounty, 'id' | 'created_at'>> & { attachments?: unknown[] };

    try {
      const updated = await baseBountyService.update(bountyId, updates);

      // baseBountyService.update swallows its errors and resolves to null, so
      // a rejected write (RLS, network, bad column) would otherwise look like
      // a success here and the confirmation screen would show details that
      // were never persisted. Convert it back into a throw so the caller's
      // retry path runs.
      if (!updated) {
        throw new Error('Could not save these details. Please try again.');
      }

      await analyticsService.trackEvent('bounty_details_added', {
        bountyId: String(bountyId),
        hasLocation: isInPerson && draft.latitude != null && draft.longitude != null,
        hasSchedule: !!draft.scheduleType,
        hasDescription: (draft.description || '').trim().length > 0,
        attachmentCount: draft.attachments?.length || 0,
      });

      return updated;
    } catch (error) {
      console.error('Error updating bounty details:', error);
      throw error;
    }
  },

  /**
   * Check network connectivity (simple check)
   */
  async checkConnectivity(): Promise<boolean> {
    try {
      // Simple ping to check if network is available.
      // Use Google's generate_204 endpoint which returns 204 when reachable.
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);

      try {
        const res = await fetch('https://www.google.com/generate_204', {
          method: 'GET',
          signal: controller.signal,
        });

        // Consider connectivity valid only for successful HTTP responses.
        return !!(res && res.ok);
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      return false;
    }
  },
};

export default bountyService;
