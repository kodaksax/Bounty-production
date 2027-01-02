import { MaterialIcons } from '@expo/vector-icons';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
    Alert,
    ScrollView,
    StyleSheet,
    Text,
    TouchableOpacity,
    View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { SignedOutJob } from '../../../components/signed-out-job';
import { BountyDetailHeader } from '../../../components/bounty-detail-header';
import { BusyLabel } from '../../../components/ui/loading';
import { BountyDetailSkeleton } from '../../../components/ui/skeleton-loaders';
import { useAuthContext } from '../../../hooks/use-auth-context';
import { useEmailCodeRequired } from '../../../hooks/use-email-code-gate';
import { isEmailCodeRequiredError, openEmailCodeSheet } from '../../../lib/services/email-code-gate';
import { useAuthProfile } from '../../../hooks/useAuthProfile';
import { useNormalizedProfile } from '../../../hooks/useNormalizedProfile';
import { useSafeBack } from '../../../hooks/useSafeBack';
import { resendVerification } from '../../../lib/services/auth-service';
import { bountyRequestService } from '../../../lib/services/bounty-request-service';
import { bountyService } from '../../../lib/services/bounty-service';
import { markHunterActivated } from '../../../lib/analytics/lifecycle';
import { markTrustContentSurface } from '../../../lib/analytics/trust-content';
import { analyticsService } from '../../../lib/services/analytics-service';
import type { Bounty } from '../../../lib/services/database.types';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../lib/themes/types';
import { formatCategoryLabel } from '../../../lib/utils/data-utils';
import { formatPublicLocation } from '../../../lib/utils/public-location';
import { describeJobWhen } from '../../../lib/utils/job-when';
import { LinearGradient } from 'expo-linear-gradient';
import { BountyStatusPanel } from '../../../components/ui/bounty-status-panel';
import {
  BOUNTY_DISPLAY_STATUS_TONES,
  formatBountyStatusLabel,
} from '../../../lib/utils/bounty-display-status';
import { StatusPill } from '../../../components/ui/status-pill';
import { getOwnerJobSurface, resolveBountyLifecycle } from '../../../lib/utils/bounty-lifecycle';
import { trustSafetyStrings } from '../../../lib/strings/trust-safety';
import { TrustSafetyNotice } from '../../../components/ui/trust-safety-notice';
import { calculateHunterEarnings } from '../../../lib/constants/fees';
import { ROUTES } from '../../../lib/routes';
import { classifyApplyFailure } from '../../../lib/utils/apply-failure';
import { normalizeReadError } from '../../../lib/utils/read-error';
import { reportError } from '../../../lib/services/monitoring';
import { showToast } from '../../../lib/toast';
import { ApplicationPitchModal } from '../../../components/application-pitch-modal';
import { IdRequirementModal } from '../../../components/id-requirement-modal';
import { ZipLocationModal } from '../../../components/zip-location-modal';
import { useApplyLocationGate } from '../../../hooks/useApplyLocationGate';
import { useRealtimeRefresh } from '../../../hooks/useRealtimeRefresh';
import { useRequestExpiryPolicy } from '../../../hooks/useRequestExpiryPolicy';
import { deriveCoarseVerificationStatus } from '../../../lib/utils/normalize-profile';
import { formatPostedAgo } from '../../../lib/utils/format-relative-date';
import { BountyTrustSignals } from '../../../components/bounty-trust-signals';
import { LiveText } from '../../../components/ui/live-motion';
import { BountyRequirementsSummary } from '../../../components/bounty-requirements-summary';
import { withAlpha } from '../../../lib/utils';
import { FactsList, NoteBox } from '../../../components/poster/blocks';
import { firstName } from '../../../lib/my-jobs/format';
import { describeJobFacts, describeTakeHome } from '../../../lib/utils/hunter-stage-copy';
import { releasesToBountyWallet } from '../../../lib/utils/payment-architecture';
import { howPaymentWorks, TakeHomeBox } from '../../../components/hunter/take-home-box';
import { formatDistanceWords } from '../../../lib/utils/poster-stage-copy';

export default function PublicBountyDetail() {
  const { id, source, position } = useLocalSearchParams<{ id?: string; source?: string; position?: string }>();
  const router = useRouter();
  // Push notifications and shared links open this screen with nothing under
  // it, so a bare router.back() would leave the back arrow dead.
  const goBack = useSafeBack();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const { session, isEmailVerified, isLoading: isAuthLoading, isAuthStale } = useAuthContext();
  const needsEmailCode = useEmailCodeRequired();
  const currentUserId = session?.user?.id ?? null;
  const signedOut = !isAuthLoading && !currentUserId && !isAuthStale;
  const { profile: authProfile } = useAuthProfile();

  const [bounty, setBounty] = useState<Bounty | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  // A failed read and a bounty that isn't there are different screens: the
  // first offers "Try again", the second can't.
  const [error, setError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  // The bounty on screen, for loadBounty: the focus refresh holds an older
  // copy of it, whose `bounty` is whatever was loaded when it was created.
  const bountyRef = useRef<Bounty | null>(null);
  bountyRef.current = bounty;

  const [hasApplied, setHasApplied] = useState(false);
  const [requestStatus, setRequestStatus] = useState<string | null>(null);
  const requestExpiryPolicy = useRequestExpiryPolicy();
  const [isApplying, setIsApplying] = useState(false);
  // `isApplying` disables Send a render late; this stops a double tap
  // sending the offer twice.
  const applyInFlightRef = useRef(false);
  const [showPitchModal, setShowPitchModal] = useState(false);
  /** Where to go once the offer sheet has finished closing (see onClosed below). */
  const routeAfterPitchCloseRef = useRef<string | null>(null);
  // Shown inside the offer sheet, which stays open (with the pitch) when
  // sending again could work.
  const [applyError, setApplyError] = useState<string | null>(null);
  const [showIdRequirementModal, setShowIdRequirementModal] = useState(false);
  // SBA-02: ZIP before applying to in-person work with no saved location.
  const applyLocationGate = useApplyLocationGate(currentUserId);
  const resendInFlightRef = useRef(false);

  const routeBountyId = React.useMemo(() => {
    const raw = Array.isArray(id) ? id[0] : id;
    return raw && String(raw).trim().length > 0 ? String(raw) : null;
  }, [id]);

  // bounty_viewed fires once per (bountyId) load — guarded so remounts of the
  // same route (e.g. a parent re-render) don't double count.
  const viewFiredForIdRef = useRef<string | null>(null);
  // Stamped alongside bounty_viewed — anchor for bounty_claim_submitted's
  // seconds_from_view_to_submit.
  const viewedAtRef = useRef<number>(Date.now());

  useEffect(() => {
    if (!routeBountyId) {
      setNotFound(true);
      setIsLoading(false);
      return;
    }
    // Signed out, the read is refused: SignedOutJob is shown instead.
    if (isAuthLoading || signedOut) return;
    loadBounty(routeBountyId);
    // loadBounty is recreated each render; who is asking is what matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeBountyId, currentUserId, isAuthLoading, signedOut]);

  /**
   * @param silent Re-read without swapping the screen for the full-page
   *   spinner — used by the focus refresh below, where flashing a loader over
   *   content the reader is already looking at is worse than a brief staleness.
   */
  // Two quick edits start two reads; only the newest may land.
  const loadSeqRef = useRef(0);
  const loadBounty = async (bountyId: string, silent = false) => {
    const seq = ++loadSeqRef.current;
    const superseded = () => seq !== loadSeqRef.current;
    try {
      if (!silent) setIsLoading(true);
      setError(null);
      // throwOnError: only a read that worked and found no row is "not
      // available"; a dropped connection goes to the catch and its retry.
      const data = await bountyService.getById(bountyId, { throwOnError: true });
      if (superseded()) return;

      if (!data) {
        setNotFound(true);
        return;
      }

      setNotFound(false);
      setBounty(data);

      if (viewFiredForIdRef.current !== bountyId) {
        viewFiredForIdRef.current = bountyId;
        viewedAtRef.current = Date.now();
        const posterIdForView = data.poster_id || data.user_id;
        const secondsSincePosted = data.created_at
          ? Math.max(0, Math.round((Date.now() - new Date(data.created_at).getTime()) / 1000))
          : undefined;
        analyticsService.trackEvent('bounty_viewed', {
          bounty_id: String(data.id),
          is_own_bounty: currentUserId != null && posterIdForView != null && String(currentUserId) === String(posterIdForView),
          amount: typeof data.amount === 'number' ? data.amount : undefined,
          is_for_honor: Boolean(data.is_for_honor),
          category: data.category,
          distance_miles: data.distance_miles ?? undefined,
          seconds_since_posted: secondsSincePosted,
          source: typeof source === 'string' ? source : undefined,
          position_in_list: position != null ? Number(position) : undefined,
          surface: 'public_route',
        });
      }

      if (currentUserId && currentUserId !== data.user_id && currentUserId !== data.poster_id) {
        // throwOnError: a failed lookup is not "hasn't applied", which would
        // offer Apply on a job they already sent an offer for.
        const requests = await bountyRequestService.getAll({
          bountyId,
          userId: currentUserId,
          throwOnError: true,
        });
        if (superseded()) return;
        setHasApplied(requests.length > 0);
        setRequestStatus(requests[0]?.status ?? null);
      }
    } catch (err) {
      if (superseded()) return;
      const appError = normalizeReadError(err, { operation: 'bounty.detail.load', workflow: 'bounty' });
      reportError(appError, { screen: 'bounty_public', recovery: silent ? 'none' : 'retry_offered' });
      // A silent background re-read must not replace a perfectly readable
      // screen with an error state; the content on screen is still the last
      // thing the server confirmed. A reload the reader asked for says it
      // failed without taking the bounty away.
      if (silent) return;
      if (bountyRef.current) {
        showToast({
          message: appError.message,
          tone: 'error',
          action: { label: 'Try again', onPress: () => void loadBounty(bountyId) },
        });
        return;
      }
      setError(appError.message);
    } finally {
      // Whichever read is newest ends the spinner, even if it was a silent one.
      if (!superseded()) setIsLoading(false);
    }
  };

  // Re-read on focus. This screen fetched once per bounty id, so coming back
  // to it — from the hub, from a message, from the applied-to list — showed
  // whatever was true when it first loaded. A bounty that had since been
  // accepted, cancelled or removed still rendered an "Apply" button that
  // could only fail. Skips the very first focus, which the mount effect above
  // already covers.
  const hasFocusedOnceRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (!routeBountyId) return;
      if (!hasFocusedOnceRef.current) {
        hasFocusedOnceRef.current = true;
        return;
      }
      void loadBounty(routeBountyId, true);
      // loadBounty is stable for a given id: it closes only over setState
      // callbacks and the analytics guard refs.
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [routeBountyId])
  );

  // Someone else may claim it, or the poster edit or cancel it, while it is
  // being read.
  useRealtimeRefresh({
    topic: `bounty-public:${routeBountyId}`,
    enabled: !!routeBountyId,
    watch: [{ table: 'bounties', filter: `id=eq.${routeBountyId}` }],
    onChange: () => {
      if (routeBountyId) void loadBounty(routeBountyId, true);
    },
  });

  /**
   * The badge and the explanation below it come from the same resolve, so this
   * screen can never disagree with the card the visitor tapped to get here or
   * with the hub they land on after applying. It replaced a local
   * status→label/color switch that knew nothing about deadlines, the viewer's
   * own application, or cancellations.
   */
  const isOwnBounty = useMemo(() => {
    if (!bounty || !currentUserId) return false;
    return (
      String(bounty.user_id) === String(currentUserId) ||
      String(bounty.poster_id) === String(currentUserId)
    );
  }, [bounty, currentUserId]);

  // The poster and the hired helper belong on their own job page, not this
  // public one; a direct link must not leave them here (Whole-Job Test rerun).
  const ownerSurface = useMemo(
    () =>
      bounty
        ? getOwnerJobSurface({
            viewerId: currentUserId,
            posterId: bounty.poster_id,
            userId: bounty.user_id,
            acceptedBy: bounty.accepted_by,
          })
        : null,
    [bounty, currentUserId]
  );
  useEffect(() => {
    if (!ownerSurface || !bounty) return;
    const bountyId = String(bounty.id);
    if (ownerSurface === 'poster') {
      router.replace({ pathname: '/postings/[bountyId]', params: { bountyId } } as never);
    } else {
      router.replace({ pathname: '/in-progress/[bountyId]/hunter', params: { bountyId } } as never);
    }
  }, [ownerSurface, bounty, router]);

  const viewerRole = useMemo(() => {
    if (!bounty) return 'visitor' as const;
    if (isOwnBounty) return 'poster' as const;
    return hasApplied ? ('hunter' as const) : ('visitor' as const);
  }, [bounty, isOwnBounty, hasApplied]);

  const lifecycle = useMemo(() => {
    if (!bounty) return null;
    return resolveBountyLifecycle({
      bounty,
      role: viewerRole,
      viewerId: currentUserId,
      requestStatus,
      requestExpiryPolicy,
    });
  }, [bounty, viewerRole, requestStatus, currentUserId, requestExpiryPolicy]);

  // `deadline` is only on a few jobs from before the schedule columns.
  const jobWhen = describeJobWhen(bounty) ?? formatDue((bounty as any)?.deadline);
  // The facts list is for someone deciding whether to offer.
  const showsJobFacts = !!lifecycle && viewerRole === 'visitor' && !isOwnBounty;

  // Poster's public profile, for account age + earned ID on the trust block.
  const posterId = bounty ? String(bounty.poster_id || bounty.user_id || '') || undefined : undefined;
  const { profile: posterProfile } = useNormalizedProfile(posterId, { enabled: !!posterId && !isOwnBounty });

  const claimFailed = (
    reason: 'validation' | 'network' | 'not_eligible' | 'already_claimed',
    errorCode?: string | null
  ) => {
    if (!bounty) return;
    analyticsService.trackEvent('application_failed', {
      role: 'hunter',
      bounty_id: String(bounty.id),
      reason,
      ...(errorCode ? { error_code: errorCode } : {}),
      is_onboarding_demo: false,
    });
  };

  const handleApply = async () => {
    // Signed out, this page is SignedOutJob and has no offer button.
    if (!bounty || !currentUserId) return;

    analyticsService.trackEvent('application_started', {
      role: 'hunter',
      bounty_id: String(bounty.id),
      amount: typeof bounty.amount === 'number' ? bounty.amount : undefined,
      is_for_honor: Boolean(bounty.is_for_honor),
      source: typeof source === 'string' ? source : 'public_route',
      is_onboarding_demo: false,
    });

    // A new email account confirms its address with a code first
    // (lib/services/email-code-gate); then they tap Make an offer again.
    if (needsEmailCode) {
      claimFailed('not_eligible');
      openEmailCodeSheet();
      return;
    }

    if (!isEmailVerified) {
      claimFailed('not_eligible');
      // Offer the fix in place — an "OK"-only alert left the hunter with no
      // idea where the verification email was or how to get another one.
      const email = session?.user?.email;
      Alert.alert(
        'Confirm your email to apply',
        email
          ? `We sent a confirmation link to ${email}. Tap it, then come back and apply.`
          : 'Tap the confirmation link we emailed you, then come back and apply.',
        [
          { text: 'Not now', style: 'cancel' },
          ...(email
            ? [
                {
                  text: 'Resend email',
                  onPress: async () => {
                    // Alert buttons can't be disabled, so repeat taps (the
                    // alert re-opens on every Apply press) are dropped here
                    // while a send is still in flight.
                    if (resendInFlightRef.current) return;
                    resendInFlightRef.current = true;
                    try {
                      const result = await resendVerification(email);
                      Alert.alert(
                        result.success ? 'Email sent' : "Couldn't send email",
                        result.success
                          ? `Check ${email} (and your spam folder) for the link.`
                          : result.message || 'Please try again in a minute.'
                      );
                    } catch {
                      Alert.alert("Couldn't send email", 'Check your connection and try again.');
                    } finally {
                      resendInFlightRef.current = false;
                    }
                  },
                },
              ]
            : []),
        ]
      );
      return;
    }
    // Bounty-level trust requirement system (lib/utils/trust-tier.ts). The
    // real gate is server-side (a BEFORE INSERT trigger on bounty_requests —
    // see supabase/migrations/20260915053615_bounty_trust_tier.sql); this
    // stops an unverified hunter before they invest time in a pitch they
    // could never submit.
    if (bounty.requires_id_verified) {
      const verificationStatus = deriveCoarseVerificationStatus(
        authProfile?.stripe_identity_status,
        authProfile?.id_verification_status
      );
      if (verificationStatus !== 'verified') {
        claimFailed('not_eligible');
        analyticsService.trackEvent('trust_requirement_blocked_apply', {
          trustTier: bounty.trust_tier || 'standard',
          requiresIdVerified: true,
          bountyId: String(bounty.id),
        });
        setShowIdRequirementModal(true);
        return;
      }
    }

    // The pitch modal (components/application-pitch-modal.tsx) replaces the
    // old bare confirm Alert — it shows the same money-line copy plus a
    // "why me?" pitch field whose prominence scales with the bounty amount,
    // and calls submitApplication with the trimmed text on confirm. The ZIP
    // prompt (if needed) comes first, before they write a pitch, so the saved
    // point is on the profile when the insert measures distance from it.
    void applyLocationGate.run({ bountyId: String(bounty.id), workType: bounty.work_type }, () =>
      setShowPitchModal(true)
    );
  };

  /**
   * A refused or unconfirmed offer. Only the outcomes the hunter can't fix
   * by sending again close the sheet; the rest keep it open with the pitch
   * they wrote and say why inline (an Alert is invisible on web, and a
   * closed sheet loses the pitch).
   */
  const handleApplyFailure = (error: unknown, code?: string | null) => {
    if (isEmailCodeRequiredError(error)) {
      claimFailed('not_eligible', code);
      setShowPitchModal(false);
      openEmailCodeSheet();
      return;
    }
    const failure = classifyApplyFailure(error, code);
    const text = typeof error === 'string' ? error : (error as { message?: string } | null)?.message ?? '';
    claimFailed(
      failure.kind === 'unconfirmed'
        ? 'network'
        : failure.kind === 'id_required' || /banned|suspended/i.test(text)
          ? 'not_eligible'
          : 'validation',
      code
    );
    if (failure.kind === 'id_required') {
      setShowPitchModal(false);
      setShowIdRequirementModal(true);
      return;
    }
    if (failure.retryable) {
      setApplyError(failure.message);
      return;
    }
    setShowPitchModal(false);
    Alert.alert(failure.title, failure.message);
    // A bounty that closed under the visitor (or an offer already turned
    // down) makes the CTA stale: reload so the screen stops offering an
    // action that cannot work.
    if (failure.kind === 'closed' && routeBountyId) {
      void loadBounty(routeBountyId);
    }
  };

  /** The offer is saved: close the sheet and go to it. */
  const finishSentOffer = (request: { id?: unknown; status?: any } | undefined, pitch: string | null) => {
    if (!bounty || !currentUserId) return;
    setShowPitchModal(false);
    setHasApplied(true);
    setRequestStatus(request?.status ?? 'pending');
    const applicationId = request?.id != null ? String(request.id) : undefined;
    analyticsService.trackEvent('application_submitted', {
      role: 'hunter',
      bounty_id: String(bounty.id),
      application_id: applicationId,
      amount: typeof bounty.amount === 'number' ? bounty.amount : undefined,
      is_for_honor: Boolean(bounty.is_for_honor),
      source: typeof source === 'string' ? source : 'public_route',
      is_onboarding_demo: false,
      seconds_from_view_to_submit: Math.max(0, Math.round((Date.now() - viewedAtRef.current) / 1000)),
      had_message: !!pitch,
      attachment_count: 0,
    });
    // First accepted... no — first SUBMITTED application is the
    // hunter-activation milestone (there is no guarantee any will
    // be accepted). Once per device — see lib/analytics/lifecycle.ts.
    void markHunterActivated(currentUserId, {
      bounty_id: String(bounty.id),
      application_id: applicationId,
    });
    // The same next step as an offer sent from the feed's sheet: once the
    // sheet has closed, open the offer, which says "Offer sent to …"
    // (#1168). The sheet itself already said "Don't start until you're
    // chosen", so no second alert with a third name for it.
    routeAfterPitchCloseRef.current = `/in-progress/${bounty.id}/hunter?sent=offer`;
  };

  /**
   * After a send whose answer never arrived: the offer, if it was saved after
   * all. The feed's sheet asks the helper to tap "Check"; here the page looks
   * by itself. Null when it isn't there or the check couldn't run either.
   */
  const findSavedOffer = async () => {
    if (!bounty || !currentUserId) return null;
    try {
      const requests = await bountyRequestService.getAll({
        bountyId: bounty.id,
        userId: currentUserId,
        throwOnError: true,
      });
      return requests.find((r) => r.status === 'pending' || r.status === 'accepted') ?? null;
    } catch {
      return null;
    }
  };

  const submitApplication = async (pitch: string | null) => {
    if (!bounty || !currentUserId) return;
    if (applyInFlightRef.current) return;
    applyInFlightRef.current = true;
    setIsApplying(true);
    setApplyError(null);
    const failSend = async (error: unknown, code?: string | null) => {
      if (classifyApplyFailure(error, code).kind === 'unconfirmed') {
        const saved = await findSavedOffer();
        if (saved) {
          finishSentOffer(saved, pitch);
          return;
        }
      }
      handleApplyFailure(error, code);
    };
    try {
      const result = await bountyRequestService.create({
        bounty_id: bounty.id,
        hunter_id: currentUserId,
        status: 'pending',
        poster_id: bounty.poster_id || bounty.user_id,
        message: pitch,
      } as any);

      if (result && (result as any).success) {
        finishSentOffer((result as any).request, pitch);
      } else {
        // classifyApplyFailure keeps genuinely user-actionable copy (e.g.
        // "no longer accepting applications") and replaces the rest, so a
        // PostgREST string is never shown.
        await failSend((result && (result as any).error) || 'Failed to apply.', (result as any)?.code);
      }
    } catch (err) {
      console.error('Error applying:', err);
      await failSend(err);
    } finally {
      applyInFlightRef.current = false;
      setIsApplying(false);
    }
  };

  if (signedOut && routeBountyId) return <SignedOutJob bountyId={routeBountyId} />;

  // Wait for the session too: on a cold open it restores after the job loads,
  // and deciding before it would show a party the public page.
  if (isLoading || (isAuthLoading && !currentUserId) || ownerSurface) {
    return <BountyDetailSkeleton header={<BountyDetailHeader onBack={goBack} />} testID="bounty-detail-loading" />;
  }

  if (notFound || error || !bounty) {
    // Says what happened and what to do about it, rather than surfacing the
    // raw service message with a single backwards exit. "Not available" only
    // when the server said there is no such bounty; a failed read offers a
    // retry.
    const isMissing = notFound;
    return (
      <SafeAreaView style={s.errorContainer}>
        <MaterialIcons name={isMissing ? 'search-off' : 'cloud-off'} size={48} color={theme.errorText} />
        <Text style={s.errorText}>
          {isMissing
            ? "This bounty isn't available anymore. It may have been completed, cancelled or removed."
            : "We couldn't load this bounty. You're offline or the connection dropped — nothing has changed."}
        </Text>
        {!isMissing && (
          <TouchableOpacity
            style={s.backButton}
            onPress={() => routeBountyId && loadBounty(routeBountyId)}
            accessibilityRole="button"
            accessibilityLabel="Try again"
          >
            <MaterialIcons name="refresh" size={20} color={theme.primaryLight} />
            <Text style={s.backButtonText}>Try again</Text>
          </TouchableOpacity>
        )}
        <TouchableOpacity
          style={s.backButton}
          onPress={goBack}
          accessibilityRole="button"
          accessibilityLabel="Go back"
        >
          <MaterialIcons name="arrow-back" size={20} color={theme.primaryLight} />
          <Text style={s.backButtonText}>Go back</Text>
        </TouchableOpacity>
      </SafeAreaView>
    );
  }

  return (
    <View style={[s.container, { width: '100%', alignSelf: 'stretch' }]}>
      {/* Decorative gradient background */}
      <LinearGradient
        colors={['rgba(255,255,255,0.05)', 'transparent']}
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
      />
      
      <SafeAreaView style={{ flex: 1 }} edges={["top", "bottom"]}>
        {/* Header */}
        <BountyDetailHeader onBack={goBack} />

        <ScrollView
          style={[s.scrollView, { width: '100%' }]}
          contentContainerStyle={[s.content, { paddingBottom: 24 }]}
          showsVerticalScrollIndicator={false}
        >
          {/* Main Hero Card */}
          <View style={s.heroCard}>
            <LinearGradient
              colors={['rgba(255,255,255,0.05)', 'rgba(255,255,255,0)']}
              style={[StyleSheet.absoluteFill, { borderRadius: 24 }]}
            />
            
            <View style={s.heroTopRow}>
              <StatusPill
                label={lifecycle ? formatBountyStatusLabel(lifecycle.status) : 'Open'}
                tone={lifecycle ? BOUNTY_DISPLAY_STATUS_TONES[lifecycle.status] : 'success'}
              />
              <Text style={s.bountyAge}>{formatPostedAgo(bounty.created_at)}</Text>
            </View>

            <LiveText style={s.bountyTitle}>{bounty.title}</LiveText>
            
            <View style={s.priceRow}>
              {bounty.is_for_honor ? (
                <View style={s.honorBadge}>
                  <MaterialIcons name="local-fire-department" size={24} color={theme.warningText} />
                  <Text style={s.honorText}>For Honor</Text>
                </View>
              ) : (
                <LiveText style={s.amount}>${bounty.amount}</LiveText>
              )}
              {((bounty as any)?.category) ? (
                <View style={s.categoryPill}>
                  <Text style={s.categoryPillText}>{formatCategoryLabel((bounty as any).category)}</Text>
                </View>
              ) : null}
            </View>

            <View style={s.divider} />
            
            <View style={s.posterInfo}>
              <View style={s.avatarPlaceholder}>
                <MaterialIcons name="person" size={24} color={theme.textSecondary} />
              </View>
              <View style={s.posterTextGroup}>
                <Text style={s.posterLabel}>Posted by</Text>
                <LiveText style={s.posterName}>{(bounty as any).username || 'Anonymous'}</LiveText>
              </View>
            </View>
          </View>

          {/* Funding state + poster evidence for a hunter deciding whether to
              apply. The poster has their own dashboard for this. */}
          {!isOwnBounty && (
            <BountyTrustSignals bountyId={bounty.id} posterId={posterId} poster={posterProfile} />
          )}

          {/* What this state means for the person reading it. No action button
              here: the sticky Apply / View-your-application control below is
              already this screen's single primary action. */}
          {/* Focus-first H.1 / X.2: for someone deciding whether to offer, the
              job's state in a sentence and the facts that matter. Anyone with
              an application (or the poster) keeps the lifecycle banner. */}
          {lifecycle && showsJobFacts ? (
            <>
              {lifecycle.status === 'open' ? (
                <NoteBox
                  tone="g"
                  icon="check-circle"
                  title="Taking offers"
                  text={`${firstName((bounty as any).username) ?? 'The poster'} hasn't chosen anyone yet.`}
                  testID="job-taking-offers"
                />
              ) : lifecycle.status === 'in_progress' ? (
                <NoteBox
                  tone="n"
                  icon="lock"
                  title="Someone's already doing this job"
                  // DESIGN-GAP: the hire time isn't loaded here, so the handoff's "{when}" is left out.
                  text={`${firstName((bounty as any).username) ?? 'The poster'} chose a helper, so it isn't taking offers.`}
                  testID="job-already-taken"
                />
              ) : (
                <BountyStatusPanel state={lifecycle} role={viewerRole} variant="banner" />
              )}
              <FactsList
                testID="job-facts"
                rows={describeJobFacts({
                  posterName: (bounty as any).username ?? null,
                  amount: bounty.amount,
                  isForHonor: bounty.is_for_honor,
                  online: bounty.work_type === 'online',
                  distanceText: formatDistanceWords((bounty as any).distance_miles ?? (bounty as any).distance_mi),
                  dueText: jobWhen,
                }).map((row) => ({ ...row, icon: row.icon as never }))}
              />
            </>
          ) : lifecycle ? (
            <BountyStatusPanel state={lifecycle} role={viewerRole} variant="banner" />
          ) : null}

          {/* "What will I earn?", answered before the decision. Same rule the
              HunterEarningsCard it replaces used: anyone but the poster, paid
              jobs only (TakeHomeBox renders nothing for honor or $0). Its
              "How payment works" link keeps that card's analytics tag. */}
          {!isOwnBounty ? (
            <TakeHomeBox
              takeHome={describeTakeHome({
                amount: bounty.amount,
                isForHonor: bounty.is_for_honor,
                posterName: (bounty as any).username ?? null,
                releasesToWallet: releasesToBountyWallet(bounty as any),
              })}
              onHowItWorks={howPaymentWorks(router, 'hunter_earnings')}
              testID="job-take-home"
            />
          ) : null}

          {/* Details Section */}
          <View style={s.detailsCard}>
            <Text style={s.sectionTitle}>Description</Text>
            <LiveText style={s.description}>{bounty.description ? `“${bounty.description}”` : ''}</LiveText>
            <BountyRequirementsSummary value={bounty.requirements_payload} />
            
            <View style={s.infoGrid}>
              {formatPublicLocation(bounty) ? (
                <View style={s.infoBox}>
                  <View style={s.infoIconBg}>
                    <MaterialIcons name="place" size={20} color={theme.primary} />
                  </View>
                  <Text style={s.infoBoxLabel}>Location</Text>
                  <LiveText style={s.infoBoxValue}>{formatPublicLocation(bounty)}</LiveText>
                </View>
              ) : null}
              
              {bounty.work_type ? (
                <View style={s.infoBox}>
                  <View style={s.infoIconBg}>
                    <MaterialIcons name={bounty.work_type === 'online' ? 'computer' : 'directions-walk'} size={20} color={theme.primary} />
                  </View>
                  <Text style={s.infoBoxLabel}>Type</Text>
                  <Text style={s.infoBoxValue}>{bounty.work_type === 'online' ? 'Online' : 'In person'}</Text>
                </View>
              ) : null}
            </View>

            {bounty.skills_required ? (
              <View style={s.skillsSection}>
                <Text style={s.infoBoxLabel}>Skills Requirements</Text>
                <View style={s.skillsList}>
                  {bounty.skills_required.split(',').map((skill, index) => (
                    <View key={index} style={s.skillTag}>
                      <Text style={s.skillTagText}>{skill.trim()}</Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}

            {/* Anyone deciding whether to offer reads it in the facts above. */}
            {jobWhen && !showsJobFacts ? (
              <View style={s.whenBox} testID="job-when">
                <MaterialIcons name="schedule" size={20} color={theme.textSecondary} />
                <View style={s.whenText}>
                  <Text style={s.infoBoxLabel}>When</Text>
                  <LiveText style={s.whenValue}>{jobWhen}</LiveText>
                </View>
              </View>
            ) : null}
          </View>


        </ScrollView>

        {/* Primary action, pinned. It used to sit at the bottom of the
            ScrollView, so on any bounty with a real description the one thing
            the visitor came here to do was below the fold. */}
        <View style={s.actionContainer}>
          {isOwnBounty ? (
            <TouchableOpacity
              style={s.actionButton}
              onPress={() => router.push({ pathname: '/postings/[bountyId]', params: { bountyId: routeBountyId! } })}
              accessibilityRole="button"
              accessibilityLabel="Manage this bounty in your poster dashboard"
            >
              <LinearGradient
                colors={[theme.primary, theme.primary]}
                style={[StyleSheet.absoluteFill, { borderRadius: 16 }]}
              />
              <Text style={s.actionButtonText}>Manage this bounty</Text>
            </TouchableOpacity>
          ) : hasApplied ? (
            <TouchableOpacity
              style={s.actionButton}
              onPress={() => router.push(`/in-progress/${routeBountyId}/hunter`)}
              accessibilityRole="button"
              accessibilityLabel="View your application for this bounty"
            >
              <LinearGradient
                colors={[theme.primary, theme.primary]}
                style={[StyleSheet.absoluteFill, { borderRadius: 16 }]}
              />
              <Text style={s.actionButtonText}>View your application</Text>
            </TouchableOpacity>
          ) : bounty.status === 'open' ? (
            <>
              <TrustSafetyNotice message={trustSafetyStrings.beforeAcceptance} />
              {bounty.requires_id_verified && (
                <View style={s.idRequiredNotice}>
                  <MaterialIcons name="verified-user" size={14} color={theme.textSecondary} />
                  <Text style={s.idRequiredNoticeText}>This poster requires ID verification to apply.</Text>
                </View>
              )}
            <TouchableOpacity
              style={[s.actionButton, isApplying && { opacity: 0.8 }]}
              onPress={handleApply}
              disabled={isApplying}
              accessibilityRole="button"
              accessibilityLabel="Offer to do this"
              accessibilityState={{ disabled: isApplying, busy: isApplying }}
            >
              <LinearGradient
                colors={[theme.primary, theme.primary]}
                style={[StyleSheet.absoluteFill, { borderRadius: 16 }]}
              />
              {isApplying ? (
                <BusyLabel label="Sending offer…" color="#fff" textStyle={s.actionButtonText} />
              ) : (
                <Text style={s.actionButtonText}>Offer to do this</Text>
              )}
            </TouchableOpacity>
            </>
          ) : (
            // A closed bounty used to render a dead disabled button and nothing
            // else, which is a dead end: the visitor cannot act and is given
            // nowhere to go. Say why it is closed, then offer the way out.
            <>
              <View style={s.closedNotice}>
                <MaterialIcons name="lock" size={16} color={theme.textSecondary} />
                <Text style={s.closedNoticeText}>
                  {lifecycle?.status === 'in_progress'
                    ? "Someone's already doing this job, so it isn't taking offers."
                    : 'This bounty is no longer accepting applications.'}
                </Text>
              </View>
              <TouchableOpacity
                style={s.actionButton}
                onPress={() => router.replace(`${ROUTES.TABS.BOUNTY_APP}?tab=bounty` as never)}
                accessibilityRole="button"
                accessibilityLabel="Find more work"
              >
                <LinearGradient
                  colors={[theme.primary, theme.primary]}
                  style={[StyleSheet.absoluteFill, { borderRadius: 16 }]}
                />
                <Text style={s.actionButtonText}>Find more work</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      </SafeAreaView>
      {bounty && (
        <ApplicationPitchModal
          visible={showPitchModal}
          bounty={{ amount: bounty.amount, is_for_honor: bounty.is_for_honor, category: bounty.category }}
          netEarnings={calculateHunterEarnings(bounty.amount).net}
          grossAmount={calculateHunterEarnings(bounty.amount).gross}
          jobTitle={bounty.title}
          posterName={(bounty as any).username ?? null}
          releasesToWallet={releasesToBountyWallet(bounty as any)}
          isSubmitting={isApplying}
          errorMessage={applyError}
          onCancel={() => {
            setApplyError(null);
            setShowPitchModal(false);
          }}
          onSubmit={submitApplication}
          onClosed={() => {
            const next = routeAfterPitchCloseRef.current;
            routeAfterPitchCloseRef.current = null;
            if (next) router.push(next as never);
          }}
          onPitchStarted={() =>
            analyticsService.trackEvent('pitch_started', {
              bounty_id: String(bounty.id),
              amount: typeof bounty.amount === 'number' ? bounty.amount : undefined,
            })
          }
          onPitchSubmitted={(pitch) =>
            analyticsService.trackEvent('pitch_submitted', {
              bounty_id: String(bounty.id),
              amount: typeof bounty.amount === 'number' ? bounty.amount : undefined,
              pitch_length: pitch.length,
            })
          }
          onPitchBlocked={(pitchLength) =>
            analyticsService.trackEvent('pitch_blocked', {
              bounty_id: String(bounty.id),
              amount: typeof bounty.amount === 'number' ? bounty.amount : undefined,
              pitch_length: pitchLength,
            })
          }
        />
      )}
      {bounty && currentUserId && (
        <ZipLocationModal
          visible={applyLocationGate.visible}
          userId={currentUserId}
          onCancel={applyLocationGate.onCancel}
          onSaved={applyLocationGate.onSaved}
        />
      )}
      {bounty && (
        <IdRequirementModal
          visible={showIdRequirementModal}
          onCancel={() => setShowIdRequirementModal(false)}
          onVerify={() => {
            analyticsService.trackEvent('verification_started_from_requirement', {
              trustTier: bounty.trust_tier || 'standard',
              requiresIdVerified: true,
              bountyId: String(bounty.id),
            });
            setShowIdRequirementModal(false);
            markTrustContentSurface('bounty_detail');
            router.push('/verification/onboarding-explainer');
          }}
        />
      )}
    </View>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    container: {
      flex: 1,
      backgroundColor: t.background,
    },
    errorContainer: {
      flex: 1,
      backgroundColor: t.background,
      justifyContent: 'center',
      alignItems: 'center',
      gap: 16,
      padding: 24,
    },
    errorText: {
      color: t.errorText,
      fontSize: 16,
      textAlign: 'center',
    },
    backButton: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: 20,
      paddingVertical: 12,
      backgroundColor: t.surface,
      borderRadius: 99,
      gap: 8,
      marginTop: 16,
    },
    backButtonText: {
      color: t.textSecondary,
      fontSize: 14,
      fontWeight: '600',
    },
    scrollView: {
      flex: 1,
    },
    content: {
      padding: 16,
      gap: 16,
    },
    heroCard: {
      backgroundColor: t.surface,
      borderRadius: 24,
      padding: 24,
      borderWidth: 1,
      ...t.insetBorder, // pressed-in edge: dark top → light bottom
      overflow: 'hidden',
    },
    heroTopRow: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      alignItems: 'center',
      marginBottom: 16,
    },
    bountyAge: {
      color: t.primaryLight,
      fontSize: 13,
      fontWeight: '500',
    },
    bountyTitle: {
      color: t.text,
      fontSize: 28,
      fontWeight: '800',
      marginBottom: 16,
      lineHeight: 34,
    },
    priceRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      marginBottom: 20,
    },
    amount: {
      color: t.text,
      fontSize: 32,
      fontWeight: '900',
    },
    // Semantic amber — unchanged across themes
    honorBadge: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      backgroundColor: withAlpha(t.warning, 0.2),
      paddingHorizontal: 14,
      paddingVertical: 8,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: withAlpha(t.warning, 0.4),
    },
    honorText: {
      color: t.warningText,
      fontSize: 16,
      fontWeight: '800',
    },
    categoryPill: {
      backgroundColor: t.overlay,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 12,
    },
    categoryPillText: {
      color: t.textSecondary,
      fontSize: 14,
      fontWeight: '600',
    },
    divider: {
      height: 1,
      backgroundColor: t.border,
      marginVertical: 20,
    },
    posterInfo: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
    },
    avatarPlaceholder: {
      width: 44,
      height: 44,
      borderRadius: 22,
      backgroundColor: t.surfaceSecondary,
      justifyContent: 'center',
      alignItems: 'center',
      borderWidth: 1,
      borderColor: t.border,
    },
    posterTextGroup: {
      flex: 1,
    },
    posterLabel: {
      color: t.primaryLight,
      fontSize: 12,
      fontWeight: '500',
      marginBottom: 2,
    },
    posterName: {
      color: t.text,
      fontSize: 16,
      fontWeight: '600',
    },
    detailsCard: {
      backgroundColor: t.surface,
      borderRadius: 24,
      padding: 24,
      borderWidth: 1,
      ...t.insetBorder, // pressed-in edge: dark top → light bottom
      gap: 24,
    },
    sectionTitle: {
      color: t.textSecondary,
      fontSize: 18,
      fontWeight: '700',
      letterSpacing: 0.5,
    },
    description: {
      color: t.text,
      fontSize: 16,
      lineHeight: 24,
      fontWeight: '400',
    },
    infoGrid: {
      flexDirection: 'row',
      gap: 16,
    },
    infoBox: {
      flex: 1,
      backgroundColor: t.surfaceSecondary,
      borderRadius: 16,
      padding: 16,
      gap: 8,
    },
    infoIconBg: {
      width: 36,
      height: 36,
      borderRadius: 12,
      backgroundColor: t.overlay,
      justifyContent: 'center',
      alignItems: 'center',
    },
    infoBoxLabel: {
      color: t.primaryLight,
      fontSize: 12,
      fontWeight: '600',
      textTransform: 'uppercase',
      letterSpacing: 0.5,
    },
    infoBoxValue: {
      color: t.text,
      fontSize: 15,
      fontWeight: '600',
    },
    skillsSection: {
      gap: 12,
    },
    skillsList: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: 8,
    },
    skillTag: {
      backgroundColor: t.surfaceSecondary,
      paddingHorizontal: 12,
      paddingVertical: 6,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: t.border,
    },
    skillTagText: {
      color: t.text,
      fontSize: 14,
      fontWeight: '500',
    },
    whenBox: {
      flexDirection: 'row',
      alignItems: 'center',
      backgroundColor: t.surfaceSecondary,
      padding: 16,
      borderRadius: 16,
      gap: 16,
    },
    whenText: { flex: 1 },
    whenValue: {
      color: t.text,
      fontSize: 15,
      fontWeight: '600',
      marginTop: 4,
    },
    // Pinned above the safe area rather than scrolling with the content, so
    // the screen's single primary action is always on screen.
    actionContainer: {
      paddingHorizontal: 16,
      paddingTop: 12,
      paddingBottom: 8,
      gap: 10,
      backgroundColor: t.background,
      borderTopWidth: StyleSheet.hairlineWidth,
      borderTopColor: t.border,
    },
    closedNotice: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
    },
    closedNoticeText: {
      flex: 1,
      color: t.textSecondary,
      fontSize: 13,
      lineHeight: 18,
    },
    idRequiredNotice: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 6,
      marginBottom: 10,
    },
    idRequiredNoticeText: {
      flex: 1,
      color: t.textSecondary,
      fontSize: 12,
    },
    actionButton: {
      height: 56,
      borderRadius: 16,
      justifyContent: 'center',
      alignItems: 'center',
      shadowColor: t.primary,
      shadowOffset: { width: 0, height: 4 },
      shadowOpacity: 0.3,
      shadowRadius: 8,
      elevation: 5,
    },
    actionButtonText: {
      color: '#fff',
      fontSize: 16,
      fontWeight: '700',
      letterSpacing: 0.5,
    },
  });
}

/** "By Saturday, Nov 29" for a due date; null when there isn't one. */
function formatDue(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return `By ${d.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}`;
}
