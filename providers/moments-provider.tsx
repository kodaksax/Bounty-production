/**
 * Moments Queue — provider.
 *
 * The only place in the app that ties the pure engine (lib/moments/engine.ts)
 * to live React/Supabase state. Mounted once, high in the tree (see
 * app/tabs/bounty-app.tsx), so a single global <MomentSheet/> host can
 * surface contextual activation prompts anywhere in the post-auth app, not
 * just immediately after onboarding. Screens never import this file to
 * decide "should I show a prompt" — they either rely on automatic
 * state-derived evaluation, or call momentsService.enqueue() for
 * event-triggered moments (see registry.ts).
 */
import { useFocusEffect, useRouter } from 'expo-router';
import {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { useAuthContext } from '../hooks/use-auth-context';
import { useAuthProfile } from '../hooks/useAuthProfile';
import { hapticFeedback } from '../lib/haptic-feedback';
import { backfillEventMoments } from '../lib/moments/backfill';
import { useMomentsEligibilityFixEnabled } from '../lib/moments/eligibilityFixFlag';
import {
    effectiveMaxShownCount,
    evaluateNextMoment,
    isMomentResolved,
} from '../lib/moments/engine';
import { momentsService } from '../lib/moments/momentsService';
import { referralService } from '../lib/moments/referral-service';
import { hasPublishedThisRuntime, onBountyPublished } from '../lib/moments/publishSignal';
import { FIRST_POST_MOMENT, isUnpublishedPoster, MOMENT_REGISTRY } from '../lib/moments/registry';
import { momentRoute } from '../lib/moments/route';
import {
    effectiveLastSessionAt,
    evaluateReturningUser,
    getSessionCount,
    incrementSessionCount,
    noteSessionRecorded,
    shouldRecordSession,
} from '../lib/moments/sessionTracking';
import {
    MIN_MOMENT_VISIBLE_MS,
    type MomentContent,
    type MomentContext as MomentCtx,
    type MomentDefinition,
    type MomentState,
    type MomentType,
} from '../lib/moments/types';
import { analyticsService } from '../lib/services/analytics-service';
import { authProfileService } from '../lib/services/auth-profile-service';
import { locationService } from '../lib/services/location-service';
import { notificationService } from '../lib/services/notification-service';
import { supabase } from '../lib/supabase';

interface MomentsContextValue {
  activeMoment: MomentDefinition | null;
  activeContent: MomentContent | null;
  accept: () => Promise<void>;
  dismiss: () => void;
  snooze: (hours?: number) => void;
  refresh: () => Promise<void>;
}

/**
 * Has this user published a bounty, and have they published a bounty or
 * submitted an application (a bounty_requests row), ever? Backs
 * MomentContext.hasPublishedBounty / hasEngaged — see registry.ts's
 * trustPromptsAllowed and hasClearedFirstSession for what each one unlocks.
 * Two cheap head-count queries; safe to run on every refresh() alongside the
 * permission checks it's batched with below.
 */
async function fetchEngagement(
  userId: string
): Promise<{ hasPublishedBounty: boolean; hasEngaged: boolean }> {
  const [{ count: bountyCount }, { count: requestCount }] = await Promise.all([
    supabase.from('bounties').select('id', { count: 'exact', head: true }).eq('poster_id', userId),
    supabase
      .from('bounty_requests')
      .select('id', { count: 'exact', head: true })
      .eq('hunter_id', userId),
  ]);
  return { hasPublishedBounty: !!bountyCount, hasEngaged: !!bountyCount || !!requestCount };
}

/**
 * A refresh() whose fetch started before the user answered a moment can land
 * after the answer, still reading 'shown'. With moments-eligibility-fix on,
 * 'shown' is eligible again, so installing that row would re-present (and
 * count another show of) the moment the user just closed. Keep the local
 * answer unless the server has since recorded a later show.
 */
function keepLocalAnswers(
  local: Map<MomentType, MomentState>,
  fetched: Map<MomentType, MomentState>
): Map<MomentType, MomentState> {
  let merged: Map<MomentType, MomentState> | null = null;
  for (const [type, row] of fetched) {
    const mine = local.get(type);
    if (
      row.status === 'shown' &&
      mine &&
      mine.status !== 'shown' &&
      mine.status !== 'pending' &&
      mine.shownCount >= row.shownCount
    ) {
      merged ??= new Map(fetched);
      merged.set(type, mine);
    }
  }
  return merged ?? fetched;
}

/**
 * The signed-in user's primary_role. The in-memory profile loses primary_role
 * after any updateProfile write, which onboarding makes right after the role
 * is picked, so fall back to the last role the auth service saw. Without this
 * a brand-new poster reads as "no role" for her whole first session.
 *
 * Only 'poster' is recovered this way. Every existing rule already treats no
 * role like a poster, so recovering it changes nothing but the first-post
 * hold; recovering 'hunter' or 'both' would change what hunters see.
 */
function resolvePrimaryRole(
  profileRole: 'poster' | 'hunter' | 'both' | null | undefined
): 'poster' | 'hunter' | 'both' | null {
  if (profileRole) return profileRole;
  return authProfileService.getPrimaryRoleForAnalytics() === 'poster' ? 'poster' : null;
}

/** The tab-shell key for the Post tab (the bounty composer). */
const POST_SCREEN = 'postings';

/**
 * How long a navigation hold waits for the user to actually leave the host
 * screen. If the accepted action never took them anywhere, the hold lets go
 * rather than keeping every later moment off for the rest of the session.
 */
const NAVIGATION_HOLD_FALLBACK_MS = 2000;

/**
 * Set when an accepted moment sends the user to another screen ('route') or
 * to the composer ('composer'). `away` turns true once they have left.
 */
interface NavigationHold {
  kind: 'route' | 'composer';
  away: boolean;
}

const MomentsContext = createContext<MomentsContextValue | null>(null);

/**
 * Module-level "who's driving" slot backing MomentsProvider's dedupe guard
 * (see mountTokenRef below). A duplicate mount happens when navigation pushes a
 * route that re-renders app/tabs/bounty-app.tsx on top of itself (several
 * moment actions `router.push` to '/tabs/bounty-app' — see registry.ts),
 * stacking a second instance on top of the one that's still alive
 * underneath instead of the intended single tab shell. Without a guard, both
 * instances independently fetch state, evaluate, and fire markShown +
 * moment_shown for the same user — this is the "shows ~7 times" symptom in
 * BNTY-09's PostHog evidence, not just repeated real activations. Whichever
 * instance mounts FIRST claims the slot and keeps driving the queue for its
 * whole lifetime; later instances render children but stay inert (no
 * fetch/evaluate/present), so at most one MomentsProvider is ever "live" at
 * a time. This is a defensive backstop, not a fix for the duplicate
 * navigation itself — that's a separate, larger change to the moments that
 * `router.push('/tabs/bounty-app')` from an already-mounted bounty-app.
 *
 * When the primary instance unmounts, it releases the slot and notifies
 * every still-mounted demoted instance (see momentsSlotListeners below) so
 * one of them can take over instead of every remaining duplicate staying
 * permanently inert for the rest of the app session.
 */
let liveMomentsInstance: object | null = null;
const momentsSlotListeners = new Set<() => void>();

function claimMomentsSlot(token: object): boolean {
  if (liveMomentsInstance === null) {
    liveMomentsInstance = token;
    return true;
  }
  return false;
}

function releaseMomentsSlot(token: object) {
  if (liveMomentsInstance === token) {
    liveMomentsInstance = null;
    momentsSlotListeners.forEach(listener => listener());
  }
}

/** Resolvers for MomentAction.inline — kept here, not in the registry, since they need live services/hooks. */
const INLINE_HANDLERS: Record<string, () => Promise<boolean>> = {
  request_notifications: async () => {
    const token = await notificationService.requestPermissionsAndRegisterToken();
    return !!token;
  },
  request_location: async () => {
    const perm = await locationService.requestPermission();
    return perm.granted;
  },
  // Delegates to referralService, which is the single feature-detection
  // point for whether a real referral system exists yet (see
  // lib/moments/referral-service.ts). Keeps this moment fully defined and
  // demonstrates the registry supports growth moments without any
  // framework change once a real share flow ships.
  share_invite: async () => referralService.shareInvite(),
};

interface MomentsProviderProps {
  children: React.ReactNode;
  /**
   * Current bottom-nav screen key (see app/tabs/bounty-app.tsx), passed
   * down so registry.ts can gate certain moments to relevant screens (e.g.
   * only offer to post a bounty while on Feed/Activity, not mid-conversation
   * in Messages). Optional so this provider still works if ever mounted
   * outside the tab shell — moments that key off activeScreen simply won't
   * be eligible in that case.
   */
  activeScreen?: string | null;
  /**
   * The tab the shell is heading to, which runs ahead of activeScreen while
   * the pager scrolls (bounty-app.tsx's barScreen). Lets a prompt that opens
   * mid-transition to Post count as triggered by Post.
   */
  targetScreen?: string | null;
  /**
   * Moves the tab shell to `screen`. Called with the Post tab when the user
   * answers "Later" (dismiss or snooze) on a prompt that opened on, or on the
   * way to, Post — so the prompt never costs them the composer they asked
   * for (SBA-06).
   */
  onContinueTo?: (screen: string) => void;
  /**
   * Moves the tab shell to the composer, attributing it to `entryPoint`.
   * Called when a moment whose action is `{ type: 'composer' }` is accepted.
   */
  onOpenComposer?: (entryPoint: string) => void;
  /**
   * True while the shell shows a sheet of its own (the app-open resume
   * prompt). No moment is selected meanwhile, so the two never stack. With
   * moments-eligibility-fix on, a moment already up is hidden rather than
   * closed, and comes back once this goes false.
   */
  suppressed?: boolean;
}

export function MomentsProvider({
  children,
  activeScreen = null,
  targetScreen = null,
  onContinueTo,
  onOpenComposer,
  suppressed = false,
}: MomentsProviderProps) {
  const router = useRouter();
  const eligibilityFixEnabled = useMomentsEligibilityFixEnabled();
  const { session } = useAuthContext();
  const { profile } = useAuthProfile();
  const userId = session?.user?.id ?? null;
  // Always the latest userId, read synchronously (not via an effect) so an
  // in-flight refresh() can tell, after each await, whether the signed-in
  // user changed out from under it — see refresh()'s staleness checks.
  const userIdRef = useRef(userId);
  userIdRef.current = userId;

  const [states, setStates] = useState<Map<MomentType, MomentState>>(new Map());
  const [notifPermission, setNotifPermission] = useState<'granted' | 'denied' | 'undetermined'>(
    'undetermined'
  );
  const [locPermission, setLocPermission] = useState<'granted' | 'denied' | 'undetermined'>(
    'undetermined'
  );
  const [sessionCount, setSessionCount] = useState(0);
  // True once refresh() has resolved the real notifications/location
  // permission status at least once. Until then, notifPermission/
  // locPermission above still hold their 'undetermined' initial values,
  // which are placeholders, not a real read. Gating buildContext on this
  // (see below) is what "evaluate the permission before activation" means
  // in practice: a permission-type moment can only ever be picked as
  // activeMoment once its real status is known, closing the window where a
  // brand-new mount would otherwise treat "not fetched yet" as "undetermined,
  // ask the user" and briefly present + mark-shown a permission the user had
  // in fact already granted.
  const [permissionsChecked, setPermissionsChecked] = useState(false);
  const [hasEngaged, setHasEngaged] = useState(false);
  const [hasPublishedBounty, setHasPublishedBounty] = useState(false);
  const [activeMoment, setActiveMoment] = useState<MomentDefinition | null>(null);
  const [activeContent, setActiveContent] = useState<MomentContent | null>(null);
  const shownAtRef = useRef<number | null>(null);
  // Whether the moment on screen opened while the user was on, or heading
  // to, the Post tab — see onContinueTo. Latest screen values are read
  // through refs so the presentation effect doesn't re-fire on navigation.
  const triggeredByPostRef = useRef(false);
  const screensRef = useRef({ activeScreen, targetScreen });
  screensRef.current = { activeScreen, targetScreen };
  const onContinueToRef = useRef(onContinueTo);
  onContinueToRef.current = onContinueTo;
  const onOpenComposerRef = useRef(onOpenComposer);
  onOpenComposerRef.current = onOpenComposer;
  // Accepting a moment that navigates or opens the composer holds the queue
  // until the user is back on the host screen. Without it the next moment
  // qualified at once (activeScreen still names the tab the prompt opened on)
  // and its sheet opened on top of the screen just pushed.
  const navigationHoldRef = useRef<NavigationHold | null>(null);
  const [navigationHeld, setNavigationHeld] = useState(false);
  const releaseNavigationHold = useCallback(() => {
    navigationHoldRef.current = null;
    setNavigationHeld(false);
  }, []);
  // Read by the auto-expire effect, which must leave the moment on screen alone.
  const activeMomentRef = useRef(activeMoment);
  activeMomentRef.current = activeMoment;
  // Dedupe guard for duplicate MomentsProvider mounts (see liveMomentsInstance
  // doc comment above). Claiming the slot happens in an effect — not during
  // render — so an interrupted/discarded render (concurrent React) can never
  // claim the slot without actually committing. Declared before every other
  // effect below so isPrimary() is already correct by the time they run in
  // this same commit (passive effects fire in declaration order).
  const mountTokenRef = useRef<object>({});
  const isPrimaryRef = useRef(false);
  const isPrimary = useCallback(() => isPrimaryRef.current, []);
  // Bumped whenever this instance transitions from demoted to primary (a
  // takeover — see momentsSlotListeners above). isPrimaryRef alone can't
  // retrigger the effects below since mutating a ref isn't a React
  // dependency change; this state value is what actually wakes a
  // taken-over instance up to fetch and start evaluating.
  const [primaryVersion, setPrimaryVersion] = useState(0);
  useEffect(() => {
    const token = mountTokenRef.current;
    const tryClaim = () => {
      if (isPrimaryRef.current) return;
      if (claimMomentsSlot(token)) {
        isPrimaryRef.current = true;
        setPrimaryVersion(v => v + 1);
      }
    };
    tryClaim();
    momentsSlotListeners.add(tryClaim);
    return () => {
      momentsSlotListeners.delete(tryClaim);
      releaseMomentsSlot(token);
    };
  }, []);
  // In-flight guard for the auto-complete/expire effect below. That effect's
  // dependency array includes buildContext, whose identity changes on nearly
  // every screen navigation or profile refresh — far more often than the
  // Supabase writes it triggers can settle. Without this, a burst of re-runs
  // during one still-pending markCompleted/markExpired call all read the same
  // stale `states` snapshot and each independently re-fire the write + the
  // moment_completed/moment_expired analytics event for the same moment
  // (confirmed root cause of moment_expired[complete_profile] firing 117x/user
  // and moment_completed[enable_notifications] firing 46x/user in production —
  // not state loss on restart, which is already ruled out by the Supabase-
  // backed persistence in momentsService).
  const resolvingMomentsRef = useRef<Set<MomentType>>(new Set());
  // Backfill (see lib/moments/backfill.ts) only ever needs to run once per
  // signed-in session — after it resolves, a state row exists either way,
  // so this ref is purely to avoid re-issuing the count queries while that
  // first resolution is still in flight across repeated foreground refreshes.
  const backfillAttemptedForUserRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    // A demoted (non-primary) instance never fetches, evaluates, or writes —
    // see liveMomentsInstance's doc comment. Its own `states`/`activeMoment`
    // simply stay at their inert initial values.
    if (!isPrimary()) return;
    const requestUserId = userId;
    if (!requestUserId) {
      setStates(new Map());
      setActiveMoment(null);
      setActiveContent(null);
      return;
    }
    const [fetchedStates, notifStatus, locStatus, engagement] = await Promise.all([
      momentsService.fetchStates(requestUserId),
      notificationService.getPermissionStatus(),
      locationService.getPermissionStatus(),
      fetchEngagement(requestUserId),
    ]);
    // The signed-in user can change while the fetch above is in flight
    // (sign-out/sign-in racing this request). Bail out rather than applying
    // a late response for a user who is no longer current — the [userId,
    // primaryVersion] reset effect below already wiped this state for
    // whoever is current now, and a stale apply here would resurrect it.
    if (userIdRef.current !== requestUserId) return;
    setNotifPermission(notifStatus);
    setLocPermission(locStatus.status);
    // A publish this runtime saw counts even before its row is readable (a
    // publish queued offline), so a refresh can't put a poster's held moments
    // back on hold.
    const publishedLocally = hasPublishedThisRuntime(requestUserId);
    const hasPublished = engagement.hasPublishedBounty || publishedLocally;
    setHasEngaged(engagement.hasEngaged || publishedLocally);
    setHasPublishedBounty(hasPublished);

    // Backfill event-triggered moments for users who onboarded before this
    // wiring existed (new users get these enqueued directly in
    // hooks/useCompleteOnboarding.ts instead). Gated to once per user per app
    // session; safe to skip entirely once state rows exist (the common case).
    let resolvedStates = fetchedStates;
    if (backfillAttemptedForUserRef.current !== requestUserId) {
      backfillAttemptedForUserRef.current = requestUserId;
      await backfillEventMoments(requestUserId, profile?.primary_role, fetchedStates).catch(() => {
        // Best-effort — if this fails, it'll be retried next session since
        // no state row will have been created.
        backfillAttemptedForUserRef.current = null;
      });
      if (userIdRef.current !== requestUserId) return;
      // Re-fetch so a moment enqueued/completed by the backfill above is
      // reflected in this refresh cycle instead of waiting for the next one.
      resolvedStates = await momentsService.fetchStates(requestUserId);
      if (userIdRef.current !== requestUserId) return;
    }
    // Install the real state map and flip readiness in the same tick, so
    // buildContext/evaluateNextMoment can never observe permissionsChecked
    // === true against a still-empty or stale `states` map. That gap used
    // to let evaluateNextMoment pick up an existing dismissed/snoozed/
    // completed moment before the real map landed and mark it shown again
    // — see permissionsChecked's doc comment.
    const finalStates = resolvedStates;
    setStates(prev => (eligibilityFixEnabled ? keepLocalAnswers(prev, finalStates) : finalStates));
    setPermissionsChecked(true);

    // Session tracking for inactive_user_return + future lifecycle
    // campaigns (see lib/moments/sessionTracking.ts). Read-then-write against
    // profiles.last_session_at, throttled so foreground/background toggles
    // within a session don't spam the DB. The profile in memory is never
    // re-read after the write below, so it's combined with this runtime's own
    // record of that write — see effectiveLastSessionAt.
    const lastSessionAt = effectiveLastSessionAt(requestUserId, profile?.last_session_at ?? null);
    const { isReturning, daysSinceLastSession } = evaluateReturningUser(lastSessionAt);
    // A poster who hasn't published yet is held to post_first_bounty, which
    // already covers her return. Enqueuing here would leave a "Welcome back"
    // waiting to surface after her first publish, long after she came back.
    if (isReturning && !isUnpublishedPoster(resolvePrimaryRole(profile?.primary_role), hasPublished)) {
      momentsService.enqueue(requestUserId, 'inactive_user_return', { daysSinceLastSession });
    }
    if (shouldRecordSession(lastSessionAt)) {
      const recordedAt = new Date().toISOString();
      // Before any await, so an overlapping refresh() doesn't count it twice.
      noteSessionRecorded(requestUserId, recordedAt);
      // Same throttle window doubles as this device's session-boundary
      // definition — see MomentContext.sessionCount doc comment.
      incrementSessionCount(requestUserId).then(count => {
        if (userIdRef.current === requestUserId) setSessionCount(count);
      });
      supabase
        .from('profiles')
        .update({ last_session_at: recordedAt })
        .eq('id', requestUserId)
        .then(({ error }) => {
          if (error) console.error('[moments] failed to record last_session_at', error);
        });
    } else {
      getSessionCount(requestUserId).then(count => {
        if (userIdRef.current === requestUserId) setSessionCount(count);
      });
    }
  }, [userId, profile?.primary_role, profile?.last_session_at, isPrimary, eligibilityFixEnabled]);

  useEffect(() => {
    // Reset every user-scoped readiness/data field immediately on any
    // signed-in-user change (including sign-out to null) or slot takeover,
    // rather than waiting for refresh() to resolve. Without this,
    // permissionsChecked/hasEngaged/states from the previous user stayed
    // true/populated while a new user's refresh() was still in flight,
    // letting the new user's context be evaluated with the old user's
    // permission/engagement/moment state — including first-session
    // eligibility — until that fetch landed. A takeover resets a demoted
    // instance's already-default state too, which is a harmless no-op, but
    // also (re-)triggers refresh() so a newly-promoted instance actually
    // fetches instead of waiting for the next userId change or app-foreground.
    setStates(new Map());
    setPermissionsChecked(false);
    setHasEngaged(false);
    setHasPublishedBounty(false);
    setNotifPermission('undetermined');
    setLocPermission('undetermined');
    setActiveMoment(null);
    setActiveContent(null);
    releaseNavigationHold();
    backfillAttemptedForUserRef.current = null;
    refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId, primaryVersion]);

  /**
   * Applies a status/metadata change to the in-memory `states` map
   * immediately, in addition to whatever momentsService write is also in
   * flight to Supabase. Without this, `states` only ever changes on the
   * next refresh() (mount or app-foreground) — so a dismiss/snooze/accept
   * during the current session wouldn't be reflected until then. Since the
   * "compute next moment" effect below re-evaluates on every buildContext
   * change (which includes activeScreen, i.e. essentially every bottom-nav
   * tap or onBack call), that stale snapshot would make evaluateNextMoment
   * pick the very moment the user just dismissed right back up on the next
   * button press — this is what synchronizes them so a resolved moment
   * actually stays resolved for the rest of the session.
   */
  const patchState = useCallback(
    (
      momentType: MomentType,
      patch: Partial<MomentState> | ((existing: MomentState) => Partial<MomentState>)
    ) => {
      setStates(prev => {
        const next = new Map(prev);
        const existing: MomentState = next.get(momentType) ?? {
          momentType,
          status: 'pending',
          shownCount: 0,
          firstShownAt: null,
          lastShownAt: null,
          dismissedAt: null,
          completedAt: null,
          snoozedUntil: null,
          metadata: {},
        };
        const resolved = typeof patch === 'function' ? patch(existing) : patch;
        next.set(momentType, { ...existing, ...resolved });
        return next;
      });
    },
    []
  );

  // A publish from the composer counts at once, not on the next refresh(): it
  // releases a poster's held moments while she's still on the confirmation
  // screen, which is when the notification ask is meant to arrive. The
  // database trigger completes post_first_bounty server-side; this mirrors it
  // locally so the queue doesn't offer it again in the meantime.
  useEffect(() => {
    if (!userId) return;
    return onBountyPublished(publishedUserId => {
      if (publishedUserId !== userIdRef.current || !isPrimary()) return;
      setHasPublishedBounty(true);
      setHasEngaged(true);
      patchState(FIRST_POST_MOMENT, existing =>
        existing.status === 'completed'
          ? {}
          : { status: 'completed', completedAt: new Date().toISOString() }
      );
    });
  }, [userId, isPrimary, patchState]);

  // Re-evaluate whenever the app comes back to the foreground — catches
  // permission grants/denials and profile edits made outside a live session
  // (e.g. in OS Settings) without requiring a full remount.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next: AppStateStatus) => {
      if (next === 'active') refresh();
    });
    return () => sub?.remove?.();
  }, [refresh]);

  const buildContext = useCallback((): MomentCtx | null => {
    // permissionsChecked gates the whole context, not just the permission
    // fields, so that no moment of any kind can be selected before we've
    // resolved the real notifications/location status even once — see
    // permissionsChecked's doc comment above.
    if (!userId || !profile || !permissionsChecked) return null;
    return {
      userId,
      accountCreatedAt: profile.created_at ?? null,
      sessionCount,
      activeScreen,
      hasEngaged,
      hasPublishedBounty,
      keepPresentedMoments: eligibilityFixEnabled,
      profile: {
        hasAvatar: !!profile.avatar,
        hasBio: !!profile.about,
        hasLocation: !!profile.location,
        hasSkills: !!(profile.skills && profile.skills.length > 0),
        idVerificationStatus: profile.id_verification_status ?? null,
        stripeIdentityStatus: profile.stripe_identity_status ?? null,
        stripeConnectChargesEnabled: !!profile.stripe_connect_charges_enabled,
        stripeConnectPayoutsEnabled: !!profile.stripe_connect_payouts_enabled,
        primaryRole: resolvePrimaryRole(profile.primary_role),
        balance: profile.balance ?? 0,
      },
      permissions: {
        notifications: notifPermission,
        location: locPermission,
      },
    };
  }, [
    userId,
    profile,
    permissionsChecked,
    notifPermission,
    locPermission,
    sessionCount,
    activeScreen,
    hasEngaged,
    hasPublishedBounty,
    eligibilityFixEnabled,
  ]);

  // Auto-complete state-derived moments whose underlying goal was met after
  // they were shown (e.g. user added an avatar via the profile screen, not
  // by tapping "Accept" here) — see MomentDefinition.checkCompleted.
  useEffect(() => {
    if (!isPrimary()) return;
    const ctx = buildContext();
    if (!ctx || !userId) return;

    (async () => {
      for (const def of MOMENT_REGISTRY) {
        // Skip if a previous, still-in-flight run of this same effect already
        // started resolving this moment type — this effect re-runs on every
        // buildContext identity change (essentially every screen navigation),
        // far more often than the writes below can settle. Without this guard,
        // overlapping runs all read the same pre-write `states` snapshot and
        // each independently re-fire the Supabase write + analytics event for
        // the same transition. See resolvingMomentsRef's doc comment.
        if (resolvingMomentsRef.current.has(def.type)) continue;

        const state = states.get(def.type);
        // Any non-terminal status (shown, snoozed, dismissed, pending) can
        // resolve early if the underlying goal is met through some other
        // path than tapping this moment's own primary button — e.g. the
        // user completes Stripe Connect via the wallet screen's own button
        // after having dismissed/snoozed the prompt. Keeps the persisted
        // status an accurate "completed" rather than stuck on whatever it
        // last was. A missing state (never enqueued/shown at all — e.g. a
        // permission that was already granted before this device ever hit
        // the engine's checkCompleted short-circuit in engine.ts) is treated
        // the same way, so the persisted record still ends up 'completed'
        // for backlog/reporting accuracy even though the user never saw a
        // prompt — see engine.ts's goalAlreadyMet.
        if (
          (!state || (state.status !== 'completed' && state.status !== 'expired')) &&
          def.checkCompleted?.(ctx)
        ) {
          resolvingMomentsRef.current.add(def.type);
          try {
            await momentsService.markCompleted(userId, def.type);
            patchState(def.type, { status: 'completed', completedAt: new Date().toISOString() });
            analyticsService.trackEvent('moment_completed', {
              momentType: def.type,
              source: state ? 'auto_detected' : 'auto_detected_never_shown',
              // Permission-type moments (enable_notifications, enable_location)
              // resolve to 'completed' on denial as well as grant — checkCompleted
              // only observes "no longer undetermined." Surface the outcome
              // explicitly so a moment_completed row isn't misread as a grant.
              granted:
                def.type === 'enable_notifications'
                  ? ctx.permissions.notifications === 'granted'
                  : def.type === 'enable_location'
                    ? ctx.permissions.location === 'granted'
                    : undefined,
              msSinceShown: state?.lastShownAt
                ? Date.now() - new Date(state.lastShownAt).getTime()
                : undefined,
            });
          } finally {
            resolvingMomentsRef.current.delete(def.type);
          }
          continue;
        }
        // Exhausted its maxShownCount without ever being completed or
        // explicitly dismissed/snoozed — distinguish "we gave up asking"
        // from "the user said no" in backlog/conversion reporting. Under the
        // flag this uses the same cap the engine retires on, so a moment the
        // engine will never show again can't sit at 'shown' forever.
        const expiryCap = eligibilityFixEnabled
          ? effectiveMaxShownCount(def)
          : def.maxShownCount;
        if (
          state?.status === 'shown' &&
          expiryCap != null &&
          state.shownCount >= expiryCap &&
          // The last allowed show reaches the cap the moment it is presented;
          // it hasn't been given up on while it is still on screen.
          !(eligibilityFixEnabled && activeMomentRef.current?.type === def.type)
        ) {
          resolvingMomentsRef.current.add(def.type);
          try {
            await momentsService.markExpired(userId, def.type);
            patchState(def.type, { status: 'expired' });
            analyticsService.trackEvent('moment_expired', {
              momentType: def.type,
              shownCount: state.shownCount,
            });
          } finally {
            resolvingMomentsRef.current.delete(def.type);
          }
        }
      }
    })();
  }, [states, buildContext, userId, patchState, isPrimary, eligibilityFixEnabled]);

  // Compute the single next-eligible moment. Structurally impossible to
  // surface more than one at a time — evaluateNextMoment always returns
  // at most one definition. Also guarded by isPrimary: a demoted duplicate
  // instance must never present anything of its own (see
  // liveMomentsInstance's doc comment) — its activeMoment simply stays null.
  useEffect(() => {
    if (!isPrimary()) return;
    const ctx = buildContext();
    // `suppressed` yields to another sheet the shell is showing, so two
    // modals never stack; the queue picks up again once it is answered.
    if (!userId || (suppressed && !eligibilityFixEnabled) || (!ctx && !eligibilityFixEnabled)) {
      setActiveMoment(null);
      setActiveContent(null);
      return;
    }
    if (suppressed) {
      // Under the flag a moment already up is only hidden (see `hidden`
      // below), not cleared: clearing it would re-present it, and count
      // another show, once the other sheet closes. Nothing new is picked
      // while hidden, since presenting marks a moment shown.
      const current = activeMomentRef.current;
      if (current && !isMomentResolved(states.get(current.type) ?? null)) return;
      setActiveMoment(null);
      setActiveContent(null);
      return;
    }
    // A context that is briefly unavailable (the profile reloading) says
    // nothing about the moment on screen.
    if (!ctx) return;
    if (navigationHeld) return;

    const next = evaluateNextMoment(ctx, states);
    setActiveMoment(prev => {
      // A presented moment stays until the user answers it or it is otherwise
      // closed: nothing else may replace it, including a moment with a higher
      // priority or a change in its own eligibility.
      if (eligibilityFixEnabled && prev && !isMomentResolved(states.get(prev.type) ?? null)) {
        return prev;
      }
      if (prev?.type === next?.type) return prev;
      if (next) {
        setActiveContent(next.content(ctx));
      } else {
        setActiveContent(null);
      }
      return next;
    });
  }, [states, buildContext, userId, isPrimary, suppressed, eligibilityFixEnabled, navigationHeld]);

  // A pushed route blurs the host screen; focusing it again means the user
  // came back.
  useFocusEffect(
    useCallback(() => {
      const hold = navigationHoldRef.current;
      if (hold?.kind === 'route' && hold.away) releaseNavigationHold();
      return () => {
        const current = navigationHoldRef.current;
        if (current?.kind === 'route') current.away = true;
      };
    }, [releaseNavigationHold])
  );

  // The composer is a tab in the same shell, so leaving it is a tab change.
  useEffect(() => {
    const hold = navigationHoldRef.current;
    if (hold?.kind !== 'composer') return;
    if (activeScreen === POST_SCREEN || targetScreen === POST_SCREEN) {
      hold.away = true;
    } else if (hold.away) {
      releaseNavigationHold();
    }
  }, [activeScreen, targetScreen, releaseNavigationHold]);

  useEffect(() => {
    if (!navigationHeld) return;
    const timer = setTimeout(() => {
      if (navigationHoldRef.current && !navigationHoldRef.current.away) releaseNavigationHold();
    }, NAVIGATION_HOLD_FALLBACK_MS);
    return () => clearTimeout(timer);
  }, [navigationHeld, releaseNavigationHold]);

  // Present (mark shown) whenever a new moment becomes active.
  useEffect(() => {
    if (!activeMoment || !userId) return;
    shownAtRef.current = Date.now();
    triggeredByPostRef.current =
      screensRef.current.activeScreen === POST_SCREEN ||
      screensRef.current.targetScreen === POST_SCREEN;
    const now = new Date().toISOString();
    patchState(activeMoment.type, existing => ({
      status: 'shown',
      shownCount: existing.shownCount + 1,
      firstShownAt: existing.firstShownAt ?? now,
      lastShownAt: now,
    }));
    momentsService.markShown(userId, activeMoment.type);
    analyticsService.trackEvent('moment_shown', { momentType: activeMoment.type });
  }, [activeMoment, userId, patchState]);

  // A moment held through `suppressed` stays active but off screen until the
  // shell's own sheet closes, so the two never stack.
  const hidden = eligibilityFixEnabled && suppressed;
  // Coming back into view is a fresh presentation as far as stray taps go: a
  // double-tap that answers the shell's sheet must not also answer this one.
  const wasHiddenRef = useRef(hidden);
  useEffect(() => {
    if (wasHiddenRef.current && !hidden && activeMomentRef.current) {
      shownAtRef.current = Date.now();
    }
    wasHiddenRef.current = hidden;
  }, [hidden]);

  // Nothing spaces moments apart, so resolving one can present the next in the
  // same sheet with its buttons in the same place — a double-tap then lands on
  // a moment the user never saw. Ignore such taps (the sheet stays open)
  // instead of resolving it: markDismissed would refuse the write anyway,
  // leaving local state and analytics saying "dismissed" while the server
  // still says "shown".
  //
  // A missing shownAt is treated as "not too recent": the presentation effect
  // always sets it, and if some path ever skipped that, ignoring taps would
  // trap the user in a sheet they can't close. markDismissed's own backstop
  // still reports such a dismissal.
  // A hidden moment can't have been tapped, so it is treated the same way.
  const isPresentationTooRecent = useCallback(() => {
    if (hidden) return true;
    const shownAt = shownAtRef.current;
    return shownAt != null && Date.now() - shownAt < MIN_MOMENT_VISIBLE_MS;
  }, [hidden]);

  // "Later" on a prompt the Post tap ran into carries on to the composer.
  const continueIfTriggeredByPost = useCallback(() => {
    if (!triggeredByPostRef.current) return;
    triggeredByPostRef.current = false;
    if (screensRef.current.activeScreen !== POST_SCREEN) onContinueToRef.current?.(POST_SCREEN);
  }, []);

  const dismiss = useCallback(() => {
    if (!activeMoment || !userId) return;
    if (isPresentationTooRecent()) return;
    const shownAtMs = shownAtRef.current;
    hapticFeedback.light();
    void momentsService.markDismissed(userId, activeMoment.type, shownAtMs);
    patchState(activeMoment.type, { status: 'dismissed', dismissedAt: new Date().toISOString() });
    analyticsService.trackEvent('moment_dismissed', {
      momentType: activeMoment.type,
      msVisible: shownAtRef.current ? Date.now() - shownAtRef.current : undefined,
    });
    setActiveMoment(null);
    setActiveContent(null);
    continueIfTriggeredByPost();
  }, [activeMoment, userId, patchState, isPresentationTooRecent, continueIfTriggeredByPost]);

  const snooze = useCallback(
    (hours = 24) => {
      if (!activeMoment || !userId || hidden) return;
      const snoozedUntil = new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
      momentsService.markSnoozed(userId, activeMoment.type, hours);
      patchState(activeMoment.type, { status: 'snoozed', snoozedUntil });
      analyticsService.trackEvent('moment_snoozed', { momentType: activeMoment.type, hours });
      setActiveMoment(null);
      setActiveContent(null);
      continueIfTriggeredByPost();
    },
    [activeMoment, userId, hidden, patchState, continueIfTriggeredByPost]
  );

  const accept = useCallback(async () => {
    if (!activeMoment || !userId) return;
    if (isPresentationTooRecent()) return;
    hapticFeedback.light();
    analyticsService.trackEvent('moment_accepted', { momentType: activeMoment.type });

    const def = activeMoment;
    setActiveMoment(null);
    setActiveContent(null);

    const { action } = def;
    if (action.type !== 'inline') {
      // Not resolved yet — the user still has to finish the destination
      // flow (e.g. Stripe Connect onboarding). Record that they actively
      // engaged it (distinct from merely having it shown), and snooze it
      // for its normal cooldown window: 'shown' status is deliberately
      // exempt from cooldown (see engine.ts isOnCooldown) so the currently-
      // displayed modal doesn't close itself, but that same exemption means
      // leaving it as 'shown' here would let it pop right back up on the
      // very next button press if the user backs out without finishing —
      // snoozing is what actually suppresses it once it's no longer on
      // screen. The auto-complete effect below still recognizes 'snoozed'
      // (not just 'shown'), so finishing the flow still resolves it early.
      const startedAt = new Date().toISOString();
      patchState(def.type, existing => ({
        status: 'in_progress',
        metadata: { ...existing.metadata, startedAt: existing.metadata?.startedAt ?? startedAt },
      }));
      momentsService.markStarted(userId, def.type);
      navigationHoldRef.current = {
        kind: action.type === 'composer' ? 'composer' : 'route',
        away: action.type === 'composer' && screensRef.current.activeScreen === POST_SCREEN,
      };
      setNavigationHeld(true);
      if (action.type === 'composer') {
        onOpenComposerRef.current?.(action.entryPoint);
      } else {
        // A moment about one bounty opens that bounty, not a generic tab.
        router.push(momentRoute(def, action, states.get(def.type)?.metadata) as any);
      }
      return;
    }

    const handler = INLINE_HANDLERS[action.handlerKey];
    const success = handler ? await handler() : false;
    if (success) {
      await momentsService.markCompleted(userId, def.type);
      patchState(def.type, { status: 'completed', completedAt: new Date().toISOString() });
      analyticsService.trackEvent('moment_completed', {
        momentType: def.type,
        source: 'inline_action',
        msSinceShown: shownAtRef.current ? Date.now() - shownAtRef.current : undefined,
      });
    } else {
      analyticsService.trackEvent('moment_skipped', {
        momentType: def.type,
        reason: 'inline_action_failed',
      });
    }
    await refresh();
  }, [
    activeMoment,
    userId,
    router,
    refresh,
    patchState,
    isPresentationTooRecent,
    states,
  ]);

  const value = useMemo<MomentsContextValue>(
    () => ({
      activeMoment: hidden ? null : activeMoment,
      activeContent: hidden ? null : activeContent,
      accept,
      dismiss,
      snooze,
      refresh,
    }),
    [hidden, activeMoment, activeContent, accept, dismiss, snooze, refresh]
  );

  return <MomentsContext.Provider value={value}>{children}</MomentsContext.Provider>;
}

export function useMoments(): MomentsContextValue {
  const ctx = useContext(MomentsContext);
  if (!ctx) {
    throw new Error('useMoments must be used within a MomentsProvider');
  }
  return ctx;
}
