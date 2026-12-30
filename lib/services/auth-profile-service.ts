/**
 * Auth Profile Service
 * Central service for managing authenticated user profile data
 * Ensures tight coupling between Supabase auth and profile data
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { Session } from '@supabase/supabase-js';
import { syncAccountStatus, syncInternalFlag } from '../posthog';
import { analyticsService } from './analytics-service';
import { isSupabaseConfigured, supabase, supabaseEnv } from '../supabase';
import { isTransportFailure } from '../utils/app-error';
import { logger } from '../utils/error-logger';

const PROFILE_CACHE_KEY_PREFIX = 'BE:authProfile';
const PROFILE_CACHE_EXPIRY = 30 * 60 * 1000; // 30 minutes — long enough to survive typical background restores

// Helper to generate user-specific cache key
const getProfileCacheKey = (userId: string) => `${PROFILE_CACHE_KEY_PREFIX}:${userId}`;

/**
 * Sends a request again, once, when its answer was lost on the way (#1365: the
 * profile was saved, the phone never heard back, and the user was told it
 * wasn't). Only for requests that give the same result twice.
 */
async function resendIfReplyLost<T extends { error: unknown }>(
  send: () => PromiseLike<T>
): Promise<T> {
  const first = await send();
  return isTransportFailure(first?.error) ? send() : first;
}

/** Who wrote profiles.primary_role, for the role_changed event. */
export type RoleChangeSource = 'onboarding' | 'first_action_inference';

export interface AuthProfile {
  id: string; // User ID from Supabase auth
  username: string;
  email?: string;
  avatar?: string;
  /** Nullable so it can be explicitly cleared (banner removal), distinct from "unchanged" (omitted key). */
  banner_url?: string | null;
  about?: string;
  phone?: string;
  title?: string; // Professional title/role
  location?: string; // Geographic location
  skills?: string[]; // Array of skills/expertise
  // Preset skill category tags selected on the profile (subset of
  // lib/constants/bounty-categories.ts ids). Used to power future
  // recommended-bounty notifications — not consumed anywhere yet.
  skill_categories?: string[];
  // ZIP code entered by the user (e.g. on the hunter onboarding "Browse by
  // ZIP" step). Used to match users to bounties posted in the same ZIP for a
  // future notification feature — not consumed anywhere yet.
  zip_code?: string;
  age_verified?: boolean;
  age_verified_at?: string; // ISO timestamp for audit purposes
  balance: number;
  created_at?: string;
  updated_at?: string;
  onboarding_completed?: boolean; // Track if user has completed onboarding flow
  needs_onboarding?: boolean; // Flag to indicate user needs to complete onboarding (no profile exists)
  // Phase 1 verification fields
  email_confirmed?: boolean;
  phone_verified?: boolean;
  id_verification_status?: 'unverified' | 'pending' | 'verified' | 'rejected';
  selfie_submitted_at?: string;
  // Stripe Identity fields
  stripe_identity_status?: 'unstarted' | 'requires_input' | 'processing' | 'verified' | 'canceled';
  id_verification_rejection_reason?: string;
  verified_since?: string;
  display_name?: string;
  // Activation-related fields, natively exposed here so callers (e.g.
  // providers/moments-provider.tsx) don't need a separate ad-hoc query
  // against `profiles` just to evaluate activation-moment eligibility.
  primary_role?: 'poster' | 'hunter' | 'both';
  stripe_connect_charges_enabled?: boolean;
  stripe_connect_payouts_enabled?: boolean;
  stripe_connect_account_linked?: boolean;
  last_session_at?: string;
  // Moderation status. Read by providers/auth-provider.tsx right after
  // sign-in/session-restore to force-sign-out and route banned/suspended
  // users away from the app -- see 20260726000000_enforce_account_status.sql.
  account_status?: 'active' | 'suspended' | 'banned';
  // True for the team's own QA/seed accounts (profiles.is_internal). Single
  // source of truth for "is this a real user" -- gates the
  // "show test bounties" toggle (hooks/useShowTestBounties.ts) and nothing
  // else. Never derive this from an email pattern client-side.
  is_internal?: boolean;
}

interface CachedProfile {
  profile: AuthProfile;
  timestamp: number;
}

export class AuthProfileService {
  private static instance: AuthProfileService;
  private currentSession: Session | null = null;
  private currentProfile: AuthProfile | null = null;
  private listeners: ((profile: AuthProfile | null) => void)[] = [];
  private externalProfileCache = new Map<string, CachedProfile>();
  // Re-entrancy guard for notification cycles. If notifyListeners is called
  // while a notification is already in progress, the latest pending profile
  // will be scheduled to run after the current cycle completes. This preserves
  // synchronous delivery semantics for `subscribe()` while preventing
  // recursive feedback loops.
  private isNotifying = false;
  private hasPendingNotification = false;
  private pendingProfile: AuthProfile | null = null;
  // Monotonic id of the most recent fetchAndSyncProfile call, used to discard
  // results from fetches that have been superseded.
  //
  // This was a Date.now() timestamp, which two calls in the same millisecond
  // (a sign-out immediately followed by a sign-in, say) would share -- making
  // the "is this result stale?" comparison silently useless in exactly the
  // account-switch race it exists to catch. A counter cannot collide.
  private latestFetchSequence: number = 0;
  // Set when the most recent fetch failed (network/permission/RPC error) as
  // opposed to genuinely finding no row for this user. Consumers (onboarding
  // gate, profile screen) must not treat a fetch failure the same as "new
  // user, no profile yet" -- that conflation is what caused already-onboarded
  // users to be routed back into username collection and see "Profile not
  // found" during the 2026-07-19 profiles-SELECT-REVOKE incident, when a
  // client still on the pre-get_my_profile() bundle got 403s on its own
  // profile reads. See docs/onboarding/ for the incident writeup.
  private lastFetchError: string | null = null;
  // The user id whose profile fetch has run to completion (successfully, with
  // a confirmed-missing row, or with an error that was fully handled).
  //
  // `subscribe()` notifies new listeners synchronously with whatever
  // `currentProfile` happens to be -- which is `null` for the entire window
  // between "a session exists" and "the profile query came back". Consumers
  // that make a ROUTING decision from the profile (app/onboarding/index.tsx)
  // must be able to tell that null apart from a resolved "this user has no
  // profile", or they route a freshly-signed-in user as if they were brand
  // new. See isProfileResolved().
  private profileResolvedForUserId: string | null = null;
  // The last primary_role seen for this user. role_changed needs the value
  // from before a write, and currentProfile loses it after any updateProfile.
  private storedPrimaryRole: {
    userId: string;
    role: AuthProfile['primary_role'] | null;
  } | null = null;
  private profileUpdateTails = new Map<string, Promise<void>>();

  private constructor() {}

  static getInstance(): AuthProfileService {
    if (!AuthProfileService.instance) {
      AuthProfileService.instance = new AuthProfileService();
    }
    return AuthProfileService.instance;
  }

  /**
   * Does a profile row exist for this user?
   *
   * Unlike `getProfileById`, which collapses every failure mode (network
   * error, expired JWT, PostgREST error, Supabase not configured) into the
   * same `null` it returns for a genuinely absent row, this reports the three
   * cases separately:
   *
   *   'exists'  — the query succeeded and returned a row.
   *   'missing' — the query succeeded and returned zero rows. The row is
   *               really gone; callers may treat the user as needing onboarding.
   *   'unknown' — the query failed. Says NOTHING about the row. Callers must
   *               NOT treat this as 'missing'.
   *
   * The 'unknown' case exists because conflating it with 'missing' is what
   * sent already-onboarded users back through onboarding whenever they
   * returned to a backgrounded app on a cold/slow network: the resume-time
   * verification fetch failed, and the failure was read as proof of a deleted
   * profile. Same class of bug as the 2026-07-19 incident recorded on
   * `lastFetchError` above.
   *
   * Reads `public_profiles` (the curated cross-user view, which bypasses
   * base-table RLS via view-owner privilege) so this works regardless of
   * whether the session's JWT has finished refreshing.
   */
  async profileRowStatus(userId: string): Promise<'exists' | 'missing' | 'unknown'> {
    if (!isSupabaseConfigured) {
      // No backend to ask — absence of evidence, not evidence of absence.
      return 'unknown';
    }

    try {
      const { data, error } = await supabase
        .from('public_profiles')
        .select('id')
        .eq('id', userId)
        .maybeSingle();

      if (error) {
        logger.warning('profileRowStatus query error', {
          userId,
          errorCode: error?.code,
          errorMessage: error?.message || error,
        });
        return 'unknown';
      }

      return data ? 'exists' : 'missing';
    } catch (error) {
      logger.warning('profileRowStatus threw', { userId, error });
      return 'unknown';
    }
  }

  /**
   * Fetch a profile by ID without mutating the authenticated profile state.
   * Useful for looking up other users (e.g., bounty posters) while keeping the
   * current session profile intact. Results are cached briefly to avoid
   * refetching for the same card renders.
   *
   * Returns `null` for a missing row AND for every failure mode. If you need
   * to tell those apart — in particular before routing a user somewhere
   * destructive like back through onboarding — use `profileRowStatus`.
   */
  async getProfileById(
    userId: string,
    options: { bypassCache?: boolean } = {}
  ): Promise<AuthProfile | null> {
    if (typeof __DEV__ !== 'undefined' && __DEV__) {
      console.log('[authProfileService] getProfileById called', { userId, isSupabaseConfigured });
    }

    if (!isSupabaseConfigured) {
      if (typeof __DEV__ !== 'undefined' && __DEV__) {
        console.error('[authProfileService] Supabase not configured - cannot fetch profile by ID');
      }
      return null;
    }

    const { bypassCache = false } = options;
    if (!bypassCache) {
      const cached = this.externalProfileCache.get(userId);
      if (cached && Date.now() - cached.timestamp < PROFILE_CACHE_EXPIRY) {
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.log('[authProfileService] Returning cached profile for userId:', userId);
        }
        return cached.profile;
      }
    }

    try {
      if (typeof __DEV__ !== 'undefined' && __DEV__) {
        console.log('[authProfileService] Fetching profile from Supabase for userId:', userId);
      }
      // This method is for viewing ANOTHER user's profile (see docstring above
      // and hooks/useNormalizedProfile.ts, which only calls this on the
      // non-self branch). Query `public_profiles` -- a curated safe-columns
      // view -- directly, rather than `profiles.select('*')`, which would
      // expose balance/Stripe IDs/risk fields/email/phone for arbitrary other
      // users. See docs/withdrawals/08-profiles-rls-migration-strategy.md.
      let data: any = null;

      try {
        // Use Supabase SDK without custom timeout wrapper
        // Allows SDK to use its internal network handling and retry logic
        const pub = await supabase
          .from('public_profiles')
          // PostgREST aliasing uses `alias:column` — alias the snake_case DB column
          // to a camelCase property so the app can read `displayName` safely.
          // `about` is included so the cross-user "Profile Complete" badge
          // (verification-badges.ts) can actually be earned -- it was
          // previously omitted here even though public_profiles exposes it,
          // so that badge always read as unearned for every other user.
          // `created_at` is the account age shown to hunters on a bounty
          // (components/bounty-trust-signals.tsx); without it the join date
          // fell back to "now" for every other user.
          .select(
            'id,username,displayName:display_name,avatar,banner_url,location,about,created_at,stripe_identity_status,verified_since'
          )
          .eq('id', userId)
          .maybeSingle();
        if (typeof __DEV__ !== 'undefined' && __DEV__) {
          console.log('[authProfileService] Public_profiles query result', {
            hasData: !!pub.data,
            hasError: !!pub.error,
          });
        }
        if (pub.error) {
          // Include error.code/message and the select used so we can trace 42703 (undefined column) errors.
          logger.warning('public_profiles fetch error', {
            userId,
            select: 'id,username,displayName:display_name,avatar,location',
            errorCode: pub.error?.code,
            errorMessage: pub.error?.message || pub.error,
            rawError: pub.error,
          });
          return null;
        }

        if (!pub.data) {
          if (typeof __DEV__ !== 'undefined' && __DEV__) {
            console.log('[authProfileService] No public_profiles row for userId:', userId);
          }
          return null;
        }

        data = pub.data;
      } catch (e) {
        console.error('[authProfileService] Public_profiles query exception:', e);
        logger.error('Error fetching public_profiles', { userId, error: e });
        return null;
      }

      // Map the public_profiles row into AuthProfile shape. Fields not present
      // in the safe-columns view (email, phone, balance, legacy id_verification_status,
      // etc.) are intentionally absent here -- this is another user's profile,
      // not the caller's own. stripe_identity_status/verified_since ARE exposed
      // (see public_profiles view) since cross-user verification badges need them.
      const profile: AuthProfile = {
        id: data.id,
        username: data.username,
        email: data.email || undefined,
        avatar: data.avatar || data.avatar_url || undefined,
        banner_url: data.banner_url || undefined,
        about: data.about || undefined,
        phone: data.phone || undefined,
        title: data.title || undefined,
        location: data.location || undefined,
        skills: Array.isArray(data.skills) ? data.skills : undefined,
        skill_categories: Array.isArray(data.skill_categories) ? data.skill_categories : undefined,
        zip_code: data.zip_code || undefined,
        age_verified: typeof data.age_verified === 'boolean' ? data.age_verified : undefined,
        age_verified_at: data.age_verified_at || undefined,
        balance: data.balance || 0,
        created_at: data.created_at || undefined,
        updated_at: data.updated_at || undefined,
        onboarding_completed:
          typeof data.onboarding_completed === 'boolean' ? data.onboarding_completed : undefined,
        // Phase 1 verification fields
        email_confirmed:
          typeof data.email_confirmed === 'boolean' ? data.email_confirmed : undefined,
        phone_verified: typeof data.phone_verified === 'boolean' ? data.phone_verified : undefined,
        id_verification_status: data.id_verification_status || undefined,
        selfie_submitted_at: data.selfie_submitted_at || undefined,
        stripe_identity_status: data.stripe_identity_status || undefined,
        id_verification_rejection_reason: data.id_verification_rejection_reason || undefined,
        verified_since: data.verified_since || undefined,
        display_name: data.display_name || undefined,
        primary_role: data.primary_role || undefined,
        stripe_connect_charges_enabled:
          typeof data.stripe_connect_charges_enabled === 'boolean'
            ? data.stripe_connect_charges_enabled
            : undefined,
        stripe_connect_payouts_enabled:
          typeof data.stripe_connect_payouts_enabled === 'boolean'
            ? data.stripe_connect_payouts_enabled
            : undefined,
        last_session_at: data.last_session_at || undefined,
      };

      console.log('[authProfileService] Successfully fetched profile', {
        username: profile.username,
        id: profile.id,
      });

      if (!bypassCache) {
        this.externalProfileCache.set(userId, {
          profile,
          timestamp: Date.now(),
        });
      }

      return profile;
    } catch (error) {
      console.error('[authProfileService] getProfileById exception:', error);
      logger.error('Error fetching profile by id', { userId, error });
      if (!bypassCache) {
        this.externalProfileCache.delete(userId);
      }
      return null;
    }
  }

  /**
   * Set the current session and fetch/sync profile
   */
  async setSession(session: Session | null): Promise<void> {
    const previousUserId = this.currentSession?.user?.id;
    const newUserId = session?.user?.id ?? null;
    if (previousUserId !== newUserId) {
      this.storedPrimaryRole = null;
    }
    this.currentSession = session;

    console.log('[authProfileService] setSession called', {
      previousUserId,
      newUserId: session?.user?.id,
      hasSession: !!session,
    });

    if (!session) {
      console.log('[authProfileService] No session, clearing profile');
      this.currentProfile = null;
      // No session means "nothing left to resolve" — see isProfileResolved().
      this.profileResolvedForUserId = null;
      this.lastFetchError = null;
      // Clear cache for the previous user if switching users
      if (previousUserId) {
        await this.clearCache(previousUserId);
      }
      this.notifyListeners(null);
      return;
    }

    // A different user (or the first user of this launch) — the previous
    // resolution says nothing about this one, so re-arm the gate before the
    // fetch starts. Consumers stay in "loading" until it completes rather than
    // routing off the outgoing user's (or a null) profile.
    if (this.profileResolvedForUserId !== session.user.id) {
      this.profileResolvedForUserId = null;
      this.lastFetchError = null;
    }

    // If switching users, clear the previous user's cache
    if (previousUserId && previousUserId !== session.user.id) {
      this.currentProfile = null;
      await this.clearCache(previousUserId);
    }

    console.log('[authProfileService] Calling fetchAndSyncProfile for userId:', session.user.id);
    // Fetch and sync profile for authenticated user
    await this.fetchAndSyncProfile(session.user.id);
    console.log(
      '[authProfileService] fetchAndSyncProfile completed, profile exists:',
      !!this.currentProfile
    );
  }

  /**
   * Get the authenticated user ID
   */
  getAuthUserId(): string | null {
    return this.currentSession?.user?.id || null;
  }

  /**
   * Get the current authenticated user's profile
   */
  getCurrentProfile(): AuthProfile | null {
    return this.currentProfile;
  }

  getPrimaryRoleForAnalytics(): AuthProfile['primary_role'] | null {
    const userId = this.getAuthUserId() ?? this.currentProfile?.id ?? null;
    if (this.storedPrimaryRole?.userId === userId) {
      return this.storedPrimaryRole.role;
    }
    return this.currentProfile?.id === userId ? this.currentProfile.primary_role ?? null : null;
  }

  /**
   * True if the most recent fetch failed (network/permission/RPC error)
   * rather than genuinely finding no profile row. Callers must check this
   * before treating a null/needs_onboarding profile as "new user" -- e.g.
   * the onboarding gate should retry or show an error instead of resetting
   * an already-onboarded user's progress, and the profile screen should
   * show a retry option instead of "Profile not found" for the self case.
   */
  getLastFetchError(): string | null {
    return this.lastFetchError;
  }

  /**
   * Has the profile for the currently-signed-in user finished resolving?
   *
   * - No session  -> true (there is nothing to resolve).
   * - Session but the fetch for THAT user id has not completed -> false.
   *
   * `getCurrentProfile()` returns `null` both before the first fetch completes
   * and (transiently) on a failed one, so it cannot answer this on its own.
   * Routing gates must wait for this to be true before treating a null/
   * incomplete profile as the truth about the user.
   */
  isProfileResolved(): boolean {
    const userId = this.getAuthUserId();
    if (!userId) return true;
    return this.profileResolvedForUserId === userId;
  }

  /**
   * Fetch profile from Supabase and sync with local cache
   * OPTIMIZATION: Check cache first for faster session restoration on app reopen
   *
   * Wrapper: opens the isProfileResolved() gate for `userId` on every exit path
   * (success, confirmed-missing row, cache hit, thrown error) and re-notifies
   * listeners afterwards, so subscribers observing that gate re-render once the
   * answer is actually known. The inner implementation does its own
   * notifyListeners() calls first; the extra notification here is idempotent
   * (listeners only setState) and is what flips consumers out of "loading".
   *
   * Both are gated on the fetch still being CURRENT. A superseded fetch --
   * a slow request for the outgoing account landing after a fast one for the
   * incoming account, or after a sign-out -- must not touch either:
   *
   *   - writing `profileResolvedForUserId = <outgoing user>` would move the
   *     gate off the user who is actually signed in, leaving that user's
   *     consumers stuck loading until the safety timeout,
   *   - notifying would re-broadcast a profile that is no longer the answer
   *     to the question anyone is asking.
   */
  async fetchAndSyncProfile(
    userId: string,
    options?: { skipCache?: boolean }
  ): Promise<AuthProfile | null> {
    const fetchSequence = ++this.latestFetchSequence;
    try {
      return await this.fetchAndSyncProfileInner(userId, fetchSequence, options?.skipCache === true);
    } finally {
      const isLatestFetch = fetchSequence === this.latestFetchSequence;
      // A sign-out or account switch during the request makes this answer
      // irrelevant regardless of ordering. (getAuthUserId() is null for the
      // few callers that fetch without an installed session; isProfileResolved()
      // already reports "resolved" in that case, so skipping is a no-op.)
      if (isLatestFetch && this.getAuthUserId() === userId) {
        this.profileResolvedForUserId = userId;
      }
      if (isLatestFetch) {
        this.notifyListeners(this.currentProfile);
      }
    }
  }

  /** @param fetchSequence - id of this fetch, assigned by the public wrapper. */
  private async fetchAndSyncProfileInner(
    userId: string,
    fetchSequence: number,
    skipCache: boolean
  ): Promise<AuthProfile | null> {
    console.log('[authProfileService] fetchAndSyncProfile START', {
      userId,
      isSupabaseConfigured,
      fetchSequence,
    });

    if (!isSupabaseConfigured) {
      console.log('[authProfileService] Supabase not configured - creating fallback profile');
      // When Supabase is not configured, return a fallback profile so the app
      // can function in development mode without full backend setup
      const normalizedUserId = (userId ?? '').toString().trim();
      const safeUserSuffix = (normalizedUserId || 'devuser').slice(0, 8);
      const fallbackProfile: AuthProfile = {
        id: userId,
        username: `user_${safeUserSuffix}`,
        email: undefined,
        about: 'Development user (Supabase not configured)',
        balance: 0,
        onboarding_completed: false,
      };
      console.log('[authProfileService] Using fallback profile:', fallbackProfile.username);
      this.currentProfile = fallbackProfile;
      await this.cacheProfile(fallbackProfile);
      this.notifyListeners(fallbackProfile);
      return fallbackProfile;
    }

    // OPTIMIZATION: Check cache first for instant session restoration
    // This allows the app to show the main screen immediately while fresh data
    // loads. allowStale: restore even a long-idle cache (then background-refresh
    // below) so returning users are never bounced to onboarding on cold resume.
    const cachedProfile = skipCache
      ? null
      : await this.loadFromCache(userId, { allowStale: true });
    if (cachedProfile) {
      console.log(
        '[authProfileService] Using cached profile for fast restoration:',
        cachedProfile.username
      );
      this.currentProfile = cachedProfile;
      // Notify listeners immediately with cached data
      this.notifyListeners(cachedProfile);
      // Continue to fetch fresh data in background (don't await to avoid blocking)
      // Pass the fetchSequence to enable race condition detection
      // Use void to explicitly indicate intentional fire-and-forget behavior
      void this.fetchFreshProfileInBackground(userId, fetchSequence).catch(error => {
        console.log(
          '[authProfileService] Background fetch failed (non-critical, using cached data):',
          error
        );
      });
      return cachedProfile;
    }

    try {
      console.log('[authProfileService] No cache found, querying Supabase profiles table...');

      // Self-profile read goes through get_my_profile() (SECURITY DEFINER,
      // hard-scoped to auth.uid()) instead of a direct select('*') — the
      // `authenticated` role's SELECT privilege on sensitive columns
      // (balance, email, phone, stripe_*) is revoked at the column level
      // (see docs/withdrawals/08-profiles-rls-migration-strategy.md step 5).
      // Callers of fetchAndSyncProfile must only ever pass the caller's own
      // id (verified: the sole non-test call site, useNormalizedProfile.ts,
      // branches to getProfileById for any other user).
      const { data, error } = await supabase.rpc('get_my_profile');

      console.log('[authProfileService] Supabase query completed', {
        hasData: !!data,
        hasError: !!error,
        errorCode: error?.code,
        errorMessage: error?.message,
      });

      if (error) {
        console.error('[authProfileService] Supabase query error:', error);
        throw error;
      }

      if (!data) {
        // get_my_profile() returns null when no row exists for auth.uid() —
        // same "needs onboarding" case the old PGRST116 branch handled.
        // This is a *confirmed* absence (the query succeeded with zero rows),
        // not a fetch failure, so clear any stale error flag.
        this.lastFetchError = null;
        console.log('[authProfileService] Profile not found, user needs to complete onboarding');
        logger.warning('Profile not found, user needs onboarding', { userId });

        const onboardingNeededProfile: AuthProfile = {
          id: userId,
          username: '', // Will be set during onboarding
          email: this.currentSession?.user?.email,
          balance: 0,
          onboarding_completed: false,
          needs_onboarding: true, // Special flag to indicate onboarding is required
        };

        this.currentProfile = onboardingNeededProfile;
        this.notifyListeners(onboardingNeededProfile);
        return onboardingNeededProfile;
      }

      if (data) {
        const profile: AuthProfile = {
          id: data.id,
          username: data.username,
          email: data.email,
          avatar: data.avatar || data.avatar_url || undefined,
          banner_url: data.banner_url || undefined,
          about: data.about,
          phone: data.phone,
          title: data.title || undefined,
          location: data.location || undefined,
          skills: Array.isArray(data.skills) ? data.skills : undefined,
          skill_categories: Array.isArray(data.skill_categories)
            ? data.skill_categories
            : undefined,
          zip_code: data.zip_code || undefined,
          age_verified: typeof data.age_verified === 'boolean' ? data.age_verified : undefined,
          age_verified_at: data.age_verified_at || undefined,
          balance: data.balance || 0,
          created_at: data.created_at,
          updated_at: data.updated_at,
          onboarding_completed:
            typeof data.onboarding_completed === 'boolean' ? data.onboarding_completed : undefined,
          // Phase 1 verification fields
          email_confirmed:
            typeof data.email_confirmed === 'boolean' ? data.email_confirmed : undefined,
          phone_verified:
            typeof data.phone_verified === 'boolean' ? data.phone_verified : undefined,
          id_verification_status: data.id_verification_status || undefined,
          selfie_submitted_at: data.selfie_submitted_at || undefined,
          stripe_identity_status: data.stripe_identity_status || undefined,
          id_verification_rejection_reason: data.id_verification_rejection_reason || undefined,
          verified_since: data.verified_since || undefined,
          display_name: data.display_name || undefined,
          primary_role: data.primary_role || undefined,
          stripe_connect_charges_enabled:
            typeof data.stripe_connect_charges_enabled === 'boolean'
              ? data.stripe_connect_charges_enabled
              : undefined,
          stripe_connect_payouts_enabled:
            typeof data.stripe_connect_payouts_enabled === 'boolean'
              ? data.stripe_connect_payouts_enabled
              : undefined,
          stripe_connect_account_linked:
            data.stripe_connect_account_id === null
              ? false
              : typeof data.stripe_connect_account_id === 'string'
                ? data.stripe_connect_account_id.length > 0
                : undefined,
          last_session_at: data.last_session_at || undefined,
          account_status: data.account_status || undefined,
          is_internal: typeof data.is_internal === 'boolean' ? data.is_internal : undefined,
        };

        if (data.primary_role !== undefined) {
          this.storedPrimaryRole = { userId, role: data.primary_role ?? null };
        }
        console.log('[authProfileService] Profile data mapped', {
          username: profile.username,
          id: profile.id,
        });
        this.lastFetchError = null;
        this.currentProfile = profile;
        await this.cacheProfile(profile);
        console.log('[authProfileService] Notifying listeners, count:', this.listeners.length);
        this.notifyListeners(profile);
        console.log('[authProfileService] fetchAndSyncProfile SUCCESS');
        return profile;
      }

      return null;
    } catch (error) {
      // Detect cases where the server returned an HTML error page (common when
      // the SUPABASE URL is misconfigured or a proxy/hosting page is returned).
      const msg = (error && ((error as any).message || String(error))) || '';
      if (
        typeof msg === 'string' &&
        (msg.includes('<!DOCTYPE') || msg.toLowerCase().includes('<html'))
      ) {
        console.error(
          '[authProfileService] Received HTML response - likely misconfigured Supabase URL'
        );
        logger.error(
          'Error fetching profile - received HTML response from Supabase. This usually means EXPO_PUBLIC_SUPABASE_URL is incorrect or points to a non-Supabase host.',
          { userId, supabaseEnv, errorSummary: msg.substring(0, 300) }
        );
      } else {
        console.error('[authProfileService] fetchAndSyncProfile ERROR:', error);
        logger.error('Error fetching profile', { userId, error });
      }

      // Mark this as a fetch failure (not a confirmed "no profile"). Consumers
      // must check getLastFetchError() before treating this as a new user.
      this.lastFetchError = msg || 'Unknown error fetching profile';

      // Try to load from cache. allowStale: the network fetch just failed, so a
      // stale cached profile is strictly better than none (prevents a returning
      // user from being treated as unauthenticated / needing onboarding).
      console.log('[authProfileService] Attempting to load from cache...');
      const cached = await this.loadFromCache(userId, { allowStale: true });
      if (cached && cached.id === userId) {
        console.log('[authProfileService] Loaded profile from cache');
        this.currentProfile = cached;
        this.notifyListeners(cached);
        return cached;
      }

      // No cache either. If we already had a real (non-onboarding-placeholder)
      // profile in memory from earlier in this session, keep it rather than
      // nulling it out — a transient/permission fetch error must never look
      // like "this user has no profile." This is what caused already-onboarded
      // users to be routed back into the username step and see "Profile not
      // found" during the 2026-07-19 profiles-SELECT-REVOKE incident.
      if (this.currentProfile && !this.currentProfile.needs_onboarding) {
        console.warn(
          '[authProfileService] Fetch failed but keeping last-known-good in-memory profile',
          { userId }
        );
        this.notifyListeners(this.currentProfile);
        return this.currentProfile;
      }

      console.error('[authProfileService] No cached profile available, returning null');
      // IMPORTANT: Always notify listeners even on failure to clear loading states
      this.currentProfile = null;
      this.notifyListeners(null);
      return null;
    }
  }

  /**
   * Fetch fresh profile data in background without blocking
   * Used after returning cached data for instant UI update
   * @param userId - The user ID to fetch profile for
   * @param callerFetchSequence - This background fetch's originating fetchAndSyncProfile id, used to discard superseded results
   * @private
   */
  private async fetchFreshProfileInBackground(
    userId: string,
    callerFetchSequence: number
  ): Promise<void> {
    try {
      console.log('[authProfileService] Fetching fresh profile in background for userId:', userId);

      // Self-profile read via get_my_profile() — see fetchAndSyncProfile for
      // why this can't be a direct select('*') anymore.
      const { data, error } = await supabase.rpc('get_my_profile');

      if (error) {
        // Don't throw — we already have cached data displayed
        console.log(
          '[authProfileService] Background fetch error (non-critical):',
          error.code,
          error.message
        );
        return;
      }

      // Check if a newer fetch has started since we began
      // This prevents race conditions where multiple background fetches complete out of order
      // Only apply results if no newer fetch has been initiated
      if (callerFetchSequence < this.latestFetchSequence) {
        console.log(
          '[authProfileService] Discarding stale background fetch result (newer fetch has started)'
        );
        return;
      }

      if (!data) {
        // get_my_profile() returns null when no row exists for auth.uid() —
        // the profile no longer exists server-side; clear the stale cache
        // and redirect to onboarding, same as the old PGRST116 branch.
        console.log(
          '[authProfileService] Background fetch: profile not found, clearing stale cache'
        );
        await this.clearCache(userId);
        const onboardingNeededProfile: AuthProfile = {
          id: userId,
          username: '',
          email: this.currentSession?.user?.email,
          balance: 0,
          onboarding_completed: false,
          needs_onboarding: true,
        };
        this.currentProfile = onboardingNeededProfile;
        this.notifyListeners(onboardingNeededProfile);
        return;
      }

      if (data) {
        const freshProfile: AuthProfile = {
          id: data.id,
          username: data.username,
          email: data.email,
          avatar: data.avatar || data.avatar_url || undefined,
          banner_url: data.banner_url || undefined,
          about: data.about,
          phone: data.phone,
          title: data.title || undefined,
          location: data.location || undefined,
          skills: Array.isArray(data.skills) ? data.skills : undefined,
          skill_categories: Array.isArray(data.skill_categories)
            ? data.skill_categories
            : undefined,
          zip_code: data.zip_code || undefined,
          age_verified: typeof data.age_verified === 'boolean' ? data.age_verified : undefined,
          age_verified_at: data.age_verified_at || undefined,
          balance: data.balance || 0,
          created_at: data.created_at,
          updated_at: data.updated_at,
          onboarding_completed:
            typeof data.onboarding_completed === 'boolean' ? data.onboarding_completed : undefined,
          // Phase 1 verification fields
          email_confirmed:
            typeof data.email_confirmed === 'boolean' ? data.email_confirmed : undefined,
          phone_verified:
            typeof data.phone_verified === 'boolean' ? data.phone_verified : undefined,
          id_verification_status: data.id_verification_status || undefined,
          selfie_submitted_at: data.selfie_submitted_at || undefined,
          stripe_identity_status: data.stripe_identity_status || undefined,
          id_verification_rejection_reason: data.id_verification_rejection_reason || undefined,
          verified_since: data.verified_since || undefined,
          display_name: data.display_name || undefined,
          primary_role: data.primary_role || undefined,
          stripe_connect_charges_enabled:
            typeof data.stripe_connect_charges_enabled === 'boolean'
              ? data.stripe_connect_charges_enabled
              : undefined,
          stripe_connect_payouts_enabled:
            typeof data.stripe_connect_payouts_enabled === 'boolean'
              ? data.stripe_connect_payouts_enabled
              : undefined,
          stripe_connect_account_linked:
            data.stripe_connect_account_id === null
              ? false
              : typeof data.stripe_connect_account_id === 'string'
                ? data.stripe_connect_account_id.length > 0
                : undefined,
          last_session_at: data.last_session_at || undefined,
          account_status: data.account_status || undefined,
          is_internal: typeof data.is_internal === 'boolean' ? data.is_internal : undefined,
        };

        if (data.primary_role !== undefined) {
          this.storedPrimaryRole = { userId, role: data.primary_role ?? null };
        }
        console.log(
          '[authProfileService] Fresh profile fetched, updating cache and notifying listeners'
        );
        this.currentProfile = freshProfile;
        await this.cacheProfile(freshProfile);
        this.notifyListeners(freshProfile);
      }
    } catch (error) {
      // Silent failure - we have cached data already displayed
      console.log('[authProfileService] Background fetch failed (non-critical):', error);
    }
  }

  /** Emits role_changed when a successful write changed profiles.primary_role. */
  private reportPrimaryRoleWrite(
    userId: string,
    nextRole: AuthProfile['primary_role'],
    source: RoleChangeSource | undefined
  ): void {
    if (nextRole === undefined) return;
    const previousRole =
      this.storedPrimaryRole?.userId === userId
        ? this.storedPrimaryRole.role
        : this.currentProfile?.id === userId
          ? (this.currentProfile.primary_role ?? null)
          : null;
    this.storedPrimaryRole = { userId, role: nextRole };
    if (previousRole === nextRole) return;
    void analyticsService.trackEvent('role_changed', {
      from: previousRole ?? 'none',
      to: nextRole,
      source: source ?? 'unknown',
    });
  }

  /**
   * Update the authenticated user's profile
   */
  async updateProfile(
    updates: Partial<Omit<AuthProfile, 'id' | 'created_at'>>,
    options?: { roleChangeSource?: RoleChangeSource }
  ): Promise<AuthProfile | null> {
    const userId = this.getAuthUserId();
    if (!userId) {
      logger.error('Cannot update profile: no authenticated user');
      return null;
    }

    if (!isSupabaseConfigured) {
      logger.error('Supabase not configured');
      return null;
    }

    return this.serializeProfileUpdate(userId, () =>
      this.updateProfileForUser(userId, updates, options)
    );
  }

  // Why the last updateProfile() for a user resolved null. updateProfile's
  // contract (AuthProfile | null) can't carry it, and many callers rely on
  // that; a screen that can act on the reason (a taken username) reads it here.
  private lastUpdateFailure: { userId: string; error: unknown } | null = null;

  /** The reason the last profile update failed, once; null if it didn't. */
  takeLastUpdateError(): unknown {
    const failure = this.lastUpdateFailure;
    this.lastUpdateFailure = null;
    return failure && failure.userId === this.getAuthUserId() ? failure.error : null;
  }

  private async serializeProfileUpdate<T>(userId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.profileUpdateTails.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => {
      release = resolve;
    });
    this.profileUpdateTails.set(userId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.profileUpdateTails.get(userId) === current) {
        this.profileUpdateTails.delete(userId);
      }
    }
  }

  private async updateProfileForUser(
    userId: string,
    updates: Partial<Omit<AuthProfile, 'id' | 'created_at'>>,
    options?: { roleChangeSource?: RoleChangeSource }
  ): Promise<AuthProfile | null> {
    this.lastUpdateFailure = null;
    try {
      // Use Supabase SDK's built-in network handling and timeouts
      // Use update() with an equality filter so unit tests that mock
      // `from('profiles').update(...).eq(...).select().single()` work
      //
      // IMPORTANT: select('id') only, not select('*'). The `authenticated`
      // role's SELECT privilege on sensitive profiles columns (balance,
      // email, phone, stripe_*) is revoked at the column level (see
      // docs/withdrawals/08-profiles-rls-migration-strategy.md step 5) — a
      // PostgREST UPDATE...RETURNING requires SELECT privilege on whatever
      // columns it returns, so selecting those columns here would fail even
      // though the UPDATE itself is allowed. `id` is never restricted; it's
      // only used to confirm a row was actually affected.
      const { data: initialRes, error: initialError } = await resendIfReplyLost(() =>
        supabase.from('profiles').update(updates).eq('id', userId).select('id').single()
      );

      // If the initial update succeeded, use its result directly and skip additional writes.
      let data: any = initialRes;
      let error: any = initialError ?? null;

      // PGRST116: the request worked and matched no row, so the profile is
      // missing. Only then is creating it right, and only with a username: the
      // column is NOT NULL, and Postgres checks that before ON CONFLICT, so an
      // upsert without one fails even when the row exists. Any other error is
      // reported as it is; upserting after it hid the real reason (#1365).
      const rowMissing = !data && (!error || error.code === 'PGRST116');
      if (rowMissing && updates.username) {
        const res: { data: any; error: any } = await supabase
          .from('profiles')
          .upsert({ id: userId, ...updates }, { onConflict: 'id' })
          .select('id')
          .single();
        data = res.data ?? null;
        error = res.data ? null : (res.error ?? initialError ?? null);
      }

      if (error) {
        throw error;
      }

      if (!data) {
        return null;
      }

      this.reportPrimaryRoleWrite(userId, updates.primary_role, options?.roleChangeSource);

      // Fetch the authoritative post-update row via the self-scoped RPC
      // instead of relying on UPDATE...RETURNING for it. get_my_profile()
      // is SECURITY DEFINER and hard-scoped to auth.uid(), so it can still
      // read the sensitive columns the `authenticated` role itself can no
      // longer SELECT directly.
      const { data: freshRow, error: rpcError } = await resendIfReplyLost(() =>
        supabase.rpc('get_my_profile')
      );
      if (rpcError || !freshRow) {
        throw rpcError ?? new Error('get_my_profile returned no row after update');
      }

      const profile: AuthProfile = {
        id: freshRow.id,
        username: freshRow.username,
        email: freshRow.email,
        avatar: freshRow.avatar || freshRow.avatar_url || undefined,
        banner_url: freshRow.banner_url || undefined,
        about: freshRow.about,
        phone: freshRow.phone,
        title: freshRow.title || undefined,
        location: freshRow.location || undefined,
        skills: Array.isArray(freshRow.skills) ? freshRow.skills : undefined,
        age_verified:
          typeof freshRow.age_verified === 'boolean' ? freshRow.age_verified : undefined,
        age_verified_at: freshRow.age_verified_at || undefined,
        balance: freshRow.balance || 0,
        created_at: freshRow.created_at,
        updated_at: freshRow.updated_at,
        onboarding_completed:
          typeof freshRow.onboarding_completed === 'boolean'
            ? freshRow.onboarding_completed
            : undefined,
      };

      if (freshRow.primary_role !== undefined) {
        this.storedPrimaryRole = { userId, role: freshRow.primary_role ?? null };
      }

      this.currentProfile = profile;
      await this.cacheProfile(profile);
      this.notifyListeners(profile);
      return profile;
    } catch (error) {
      // A suspended/banned user hits this via the profiles UPDATE RLS policy
      // (see 20260726000000_enforce_account_status.sql). This method's
      // return contract (AuthProfile | null) can't carry a specific reason
      // back to the caller without a wider signature change, and pulling in
      // lib/utils/account-status-errors.ts here would create a circular
      // import (that module reads authProfileService.getCurrentProfile() as
      // its fallback signal). In practice a suspended/banned user is signed
      // out by the account-status gate in providers/auth-provider.tsx before
      // they'd normally reach an edit screen anyway, so this only matters for
      // the narrow mid-session-ban race -- logged generically like any other
      // update failure.
      logger.error('Error updating profile', { userId, updates, error });
      this.lastUpdateFailure = { userId, error };
      return null;
    }
  }

  /**
   * Refresh the current profile from Supabase.
   *
   * With a cached profile this resolves with the cached copy and updates it in
   * the background. Pass `skipCache` to wait for what the server has now, e.g.
   * to find out whether a write landed.
   */
  async refreshProfile(options?: { skipCache?: boolean }): Promise<AuthProfile | null> {
    const userId = this.getAuthUserId();
    if (!userId) {
      return null;
    }

    return await this.fetchAndSyncProfile(userId, options);
  }

  /**
   * Subscribe to profile changes
   *
   * Immediately notifies the new subscriber synchronously with the current
   * profile value. A re-entrancy guard prevents listeners from causing
   * recursive notification loops: if notifications are triggered while a
   * delivery is in progress, the latest pending profile will be delivered
   * after the current cycle completes.
   */
  subscribe(listener: (profile: AuthProfile | null) => void): () => void {
    this.listeners.push(listener);

    // Immediately notify synchronously (preserve historical behavior).
    try {
      listener(this.currentProfile);
    } catch (e) {
      logger.error('Error in initial profile listener', { error: e });
    }

    // Return unsubscribe function
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener);
    };
  }

  /**
   * Notify all listeners of profile changes
   */
  private notifyListeners(profile: AuthProfile | null): void {
    // Every profile load funnels through here, so this is where PostHog learns
    // profiles.is_internal. Fallback/onboarding placeholders leave it
    // undefined and are skipped rather than reported as external.
    if (profile?.id && typeof profile.is_internal === 'boolean') {
      syncInternalFlag(profile.id, profile.is_internal);
    }
    // Same path for account_status, so bounty and application events say
    // whether the account was suspended or banned when they happened (DQ-10).
    if (profile?.id && profile.account_status) {
      syncAccountStatus(profile.id, profile.account_status);
    }

    // If a notification cycle is already in progress, schedule the latest
    // profile as a pending notification and return. It will be delivered
    // once the current cycle completes. This prevents re-entrant listeners
    // from causing infinite or nested notification loops while keeping
    // delivery synchronous for subscribers added via `subscribe()`.
    if (this.isNotifying) {
      this.hasPendingNotification = true;
      this.pendingProfile = profile;
      return;
    }

    this.isNotifying = true;
    try {
      const listenersSnapshot = [...this.listeners];
      for (const listener of listenersSnapshot) {
        try {
          listener(profile);
        } catch (error) {
          logger.error('Error in profile listener', { error });
        }
      }
    } finally {
      this.isNotifying = false;
      if (this.hasPendingNotification) {
        // Consume pending notification and reset the flag before delivering
        // to avoid re-entrancy races.
        this.hasPendingNotification = false;
        const next = this.pendingProfile;
        this.pendingProfile = null;
        // Deliver the pending notification synchronously as well.
        this.notifyListeners(next);
      }
    }
  }

  /**
   * Cache profile locally
   */
  private async cacheProfile(profile: AuthProfile): Promise<void> {
    try {
      const cached: CachedProfile = {
        profile,
        timestamp: Date.now(),
      };
      const cacheKey = getProfileCacheKey(profile.id);
      await AsyncStorage.setItem(cacheKey, JSON.stringify(cached));
    } catch (error) {
      logger.error('Error caching profile', { error });
    }
  }

  /**
   * Load profile from cache
   */
  private async loadFromCache(
    userId: string,
    options?: { allowStale?: boolean }
  ): Promise<AuthProfile | null> {
    try {
      const cacheKey = getProfileCacheKey(userId);
      const cachedJson = await AsyncStorage.getItem(cacheKey);
      if (!cachedJson) {
        return null;
      }

      const cached: CachedProfile = JSON.parse(cachedJson);

      // Lightweight runtime validation: guard against corrupted or partial
      // cache entries (e.g. truncated writes, schema changes, wrong-user data).
      if (
        !cached ||
        typeof cached.timestamp !== 'number' ||
        !isFinite(cached.timestamp) ||
        !cached.profile ||
        cached.profile.id !== userId
      ) {
        logger.warning('Invalid cached profile entry; discarding', { userId });
        await AsyncStorage.removeItem(cacheKey);
        return null;
      }

      // Stale-while-revalidate: callers that immediately kick off a background
      // refresh (session restore, post-failure fallback) pass `allowStale` so a
      // returning user's profile is restored INSTANTLY even after a long
      // absence. Previously, once the cache aged past PROFILE_CACHE_EXPIRY it was
      // discarded, leaving `profile` null on cold resume after long inactivity —
      // which routed already-onboarded users into /onboarding (the bootstrap
      // fast path needs a non-null profile). Freshness is still guaranteed by
      // the caller's background fetch; the cache only bridges the gap until it
      // returns. Non-restore callers keep the original expiry semantics.
      if (!options?.allowStale && Date.now() - cached.timestamp > PROFILE_CACHE_EXPIRY) {
        return null;
      }

      return cached.profile;
    } catch (error) {
      logger.error('Error loading profile from cache', { error });
      return null;
    }
  }

  /**
   * Clear profile cache for a specific user
   */
  private async clearCache(userId: string): Promise<void> {
    try {
      const cacheKey = getProfileCacheKey(userId);
      await AsyncStorage.removeItem(cacheKey);
    } catch (error) {
      logger.error('Error clearing profile cache', { error });
    }
  }

  /**
   * Clear all user-specific draft data (edit profile drafts, etc.)
   * Should be called on logout to prevent data leaks
   */
  async clearUserDraftData(userId: string): Promise<void> {
    try {
      // Clear edit profile draft
      const draftKey = `editProfile:draft:${userId}`;
      await AsyncStorage.removeItem(draftKey);

      // Clear skills data
      const skillsKey = `profileSkills:${userId}`;
      await AsyncStorage.removeItem(skillsKey);

      // Clear profile data
      const profileDataKey = `profileData:${userId}`;
      await AsyncStorage.removeItem(profileDataKey);

      // Clear profile cache
      await this.clearCache(userId);

      logger.info('Cleared user draft data', { userId });
    } catch (error) {
      logger.error('Error clearing user draft data', { error });
    }
  }
}

// Export singleton instance
export const authProfileService = AuthProfileService.getInstance();
