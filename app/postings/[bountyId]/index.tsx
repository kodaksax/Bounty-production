/**
 * app/postings/[bountyId] — the poster's workspace for one job (Focus-first
 * handoff screens A–J.4, docs/design/focus-first-poster/).
 *
 * Every stage answers the same four questions — what's happening, what it
 * means, the money truth, what comes after — under the shared workspace
 * header (job, side label for two-sided accounts, five-step bar), and keeps
 * one next step pinned under the thumb. Edit and take-down sit behind "Other
 * options"; after someone is chosen there is no self-cancel, only Help.
 *
 * What the screen says comes from lib/utils/poster-stage-copy.ts, which reads
 * the same resolved lifecycle (useBountyLifecycle → resolveBountyLifecycle)
 * the hunter is reading from their side. Money is only ever described from
 * the server's answer: the charge read for an open job (readOpenJobMoney,
 * the same read the take-down uses), the bounty's escrow state after hiring.
 *
 * Unchanged from the previous screen: the charge read, the edit lock and its
 * explanations, ?openEdit / ?openReview deep links, the refund-then-delete
 * take-down with its double-tap guards, PosterReviewModal for approval and
 * rating, and redirecting anyone who isn't the poster to their own view.
 * Choosing someone (stage D) runs the same accept / reject hooks and pay gate
 * as the job thread.
 */
import { MaterialIcons } from '@expo/vector-icons';
import { saveStructuredBountyEdit } from '../../../lib/services/bounty-requirements-service';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useMemo, useState } from 'react';
import { Alert, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AcceptFundingGate } from '../../../components/accept-funding-gate';
import { EditPostingModal } from '../../../components/edit-posting-modal';
import { trackBountyEditEntry } from '../../../components/own-bounty-edit-button';
import { NotFoundScreen } from '../../../components/not-found-screen';
import { addBountyDetails, canAddBountyDetails } from '../../../lib/services/bounty-add-details';
import {
  AddDetailsSheet,
  ApplicantProfile,
  FourQuestions,
  HelpSheet,
  IdCheckLine,
  NoteBox,
  OtherOptions,
  PeopleStrip,
  PinnedFooter,
  PosterButton,
  ProofPhotos,
  StageFooter,
  StageInlineActions,
  StageToast,
  StarRating,
  StorySoFar,
  WorkspaceHeader,
  WorkspaceTopBar,
  WorkspaceLayout,
  type OtherOption,
} from '../../../components/poster';
import { useConfirmDialog } from '../../../components/poster/confirm-dialog';
import { RewardRow } from '../../../components/poster/reward-control';
import { JobReceiptRow } from '../../../components/poster/job-receipt-row';
import { jobReceipt } from '../../../lib/utils/job-receipt';
import { describeRewardSaved } from '../../../lib/utils/reward-change';
import { CallButton, useCallLauncher } from '../../../components/calls';
import { callRefreshKey } from '../../../lib/calls/call-refresh-key';
import { PushTransition } from '../../../components/ui/slide-in-screen';
import { PosterReviewModal } from '../../../components/poster-review-modal';
import { JobWorkspaceSkeleton } from '../../../components/ui/skeleton-loaders';
import { useAuthContext } from '../../../hooks/use-auth-context';
import { repostBounty } from '../../../components/poster/repost-bounty';
import { useApplicationDecisionVisit } from '../../../hooks/useApplicationDecisionVisit';
import { useAcceptFunding } from '../../../hooks/useAcceptFunding';
import { useAcceptRequest } from '../../../hooks/useAcceptRequest';
import { formatExactAddress, useBountyExactLocation } from '../../../hooks/useBountyExactLocation';
import { useBountyLifecycle } from '../../../hooks/useBountyLifecycle';
import { useRefreshOnFocus } from '../../../hooks/useRefreshOnFocus';
import { useShownPerson } from '../../../hooks/useShownPerson';
import { useClosedOffers, useHireTime, useJobConversation, usePendingApplicants } from '../../../hooks/useJobWorkspaceData';
import { useHireBanner } from '../../../hooks/useHireBanner';
import { useJobStory } from '../../../hooks/useJobStory';
import { useGoneOffers } from '../../../hooks/useGoneOffers';
import { usePayingSlow } from '../../../hooks/usePayingSlow';
import { FOCUS_POLICY } from '../../../lib/constants/focus-policy';
import { lastPersonMessageAt, resolveHiredPhase } from '../../../lib/utils/hired-phase';
import { useUnresolvedDeposit } from '../../../hooks/useUnresolvedDeposit';
import { useRejectRequest } from '../../../hooks/useRejectRequest';
import { useRequestExpiryPolicy } from '../../../hooks/useRequestExpiryPolicy';
import { firstName, formatJobAmount, formatJobDay, getBountyCategoryIcon, getBountyCoverUri } from '../../../lib/my-jobs/format';
import { describeTakeDown, readOpenJobMoney } from '../../../lib/my-jobs/take-down';
import { useWorksBothSides } from '../../../lib/my-jobs/side-labels-store';
import type { IconName } from '../../../lib/my-jobs/types';
import { composerLinkPath } from '../../../lib/analytics/composer-entry';
import { bountyAppTabPath } from '../../../lib/navigation/bounty-app-tab';
import type { BountyRequestWithDetails } from '../../../lib/services/bounty-request-service';
import { bountyRequestService } from '../../../lib/services/bounty-request-service';
import { bountyService } from '../../../lib/services/bounty-service';
import { BountyUpdateError } from '../../../lib/services/bounty-update-error';
import {
  BountyRefundFailedError,
  canPosterCancelBounty,
  cancelAndRefundBounty,
  describeCancelRefundDone,
  type CancelRefundPlan,
} from '../../../lib/services/bounty-cancel-refund';
import type { Bounty } from '../../../lib/services/database.types';
import { trackJobWorkspaceViewed, trackWorkspacePrimaryTapped } from '../../../lib/services/focus-analytics';
import { ratingsService } from '../../../lib/services/ratings';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import { showToast } from '../../../lib/toast';
import type { PosterPalette } from '../../../lib/themes/poster-palette';
import { formatCategoryLabel } from '../../../lib/utils/data-utils';
import { getUserFriendlyError } from '../../../lib/utils/error-messages';
import { getHelpOptions, helpSubtitle, type HelpOptionSpec } from '../../../lib/utils/help-options';
import { profileIdVerified } from '../../../lib/utils/id-check-copy';
import { isPhase2Bounty, isV3Bounty } from '../../../lib/utils/payment-architecture';
import {
  describeApplicant,
  describeApplicantBrief,
  formatClock,
  posterHeaderMeta,
  type OpenJobCharge,
  type PosterActionKey,
} from '../../../lib/utils/poster-stage-copy';
import { jobStage } from '../../../lib/utils/job-stage';
import { JOB_STEP } from '../../../lib/utils/job-steps';
import { formatPublicLocation } from '../../../lib/utils/public-location';
import { describeJobWhen } from '../../../lib/utils/job-when';
import { jobStory } from '../../../lib/utils/job-story-copy';
import { markBountyRemovedLocally } from '../../../lib/utils/bounty-visibility';
import { shareBounty } from '../../../lib/utils/share-utils';
import { useWallet } from '../../../lib/wallet-context';

/** My Jobs (the tab that replaced the Inbox). */
const MY_JOBS_ROUTE = bountyAppTabPath('messages', 'myPostings');
/** The post-a-bounty flow, opened from a button here (entry_kind 'cta'). */
const POST_BOUNTY_ROUTE = composerLinkPath('cta');
/** How long a sheet takes to slide away (as in my-jobs-screen.tsx). */
const SHEET_SLIDE_MS = 350;
const noop = () => {};

export default function BountyDashboard() {
  const { bountyId, openEdit, openReview, posted, person: personParam } = useLocalSearchParams<{
    bountyId?: string;
    openEdit?: string;
    openReview?: string;
    /** Set by a link straight after publishing: stage A says so. */
    posted?: string;
    /** A request id from "Who offered": opens that person (stage D). */
    person?: string;
  }>();
  const router = useRouter();
  // `isAuthLoading` matters here: on a cold start the session restores after
  // the first render, so a poster momentarily looks like a signed-out visitor.
  // Acting on that would redirect them off their own job before auth resolved.
  const { session, isLoading: isAuthLoading } = useAuthContext();
  const currentUserId = session?.user?.id ?? null;
  const { theme } = useAppThemeContext();
  const p = theme.poster;
  const s = useMemo(() => makeStyles(p), [p]);
  const worksBothSides = useWorksBothSides(currentUserId);

  const routeBountyId = useMemo(() => {
    const raw = Array.isArray(bountyId) ? bountyId[0] : bountyId;
    return raw && String(raw).trim().length > 0 ? String(raw) : null;
  }, [bountyId]);

  const {
    bounty: loadedBounty,
    role,
    state,
    otherParty,
    applicationCount,
    submission,
    hasDispute,
    disputeId,
    dispute,
    cancellation,
    isLoading,
    error,
    notFound,
    refresh,
    liveChanges,
  } = useBountyLifecycle(routeBountyId, currentUserId);

  // A reward the server has just saved, on the whole page at once, until the
  // page's own read replaces the row it was saved over. The page said "changed
  // to $65" over a reward that still read $60 (#1244).
  const [savedReward, setSavedReward] = useState<{ amount: number; over: string | null } | null>(null);
  const bounty = useMemo(
    () =>
      savedReward && loadedBounty && (loadedBounty.updated_at ?? null) === savedReward.over
        ? { ...loadedBounty, amount: savedReward.amount }
        : loadedBounty,
    [loadedBounty, savedReward]
  );

  // Poster sees their own exact address; bounty.location is only the public label.
  const { exact: exactLocation } = useBountyExactLocation(bounty?.id, role === 'poster', bounty?.updated_at);
  const locationText = formatExactAddress(exactLocation) || (bounty ? formatPublicLocation(bounty) : null);
  const jobWhen = describeJobWhen(bounty);

  const [isRefreshing, setIsRefreshing] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [showAddDetails, setShowAddDetails] = useState(false);
  const [busyAction, setBusyAction] = useState<PosterActionKey | 'delete' | 'choose' | 'pass' | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [stars, setStars] = useState(0);
  const [alreadyRated, setAlreadyRated] = useState(false);
  // The review sheet already asked for a rating this visit (after paying, or
  // from "Send rating"): the finished page doesn't ask a second time
  // (Whole-Job Test rerun: a sheet, then stars again on the finished page).
  const [ratingOfferedHere, setRatingOfferedHere] = useState(false);
  const { ask: askConfirm, dialog: confirmDialog } = useConfirmDialog();
  const { refundEscrow, refreshFromApi } = useWallet();
  // Blocks a second tap from re-entering the refund while one is in flight.
  const cancellingRef = React.useRef(false);
  // "Add details"/"Improve bounty" notifications deep-link here with
  // ?openEdit=true so the poster lands directly in the edit modal. Guarded to
  // fire once per mount — the modal is user-closeable and shouldn't reopen.
  const autoOpenEditHandledRef = React.useRef(false);
  // That editor is why this page is open: closing it leaves again.
  const returnAfterEditRef = React.useRef(false);
  const leaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const editSavedRef = React.useRef(false);
  // The completion review and the rating step both live in PosterReviewModal
  // (the same one the chat uses).
  const [showReview, setShowReview] = useState(false);
  const [reviewStartsOnRating, setReviewStartsOnRating] = useState(false);
  // rating_reminder notifications deep-link here with ?openReview=true.
  const autoOpenReviewHandledRef = React.useRef(false);

  // Never name the poster as the one who gets paid: the other party is only
  // ever the hired hunter, and anything else falls back to a neutral phrase.
  const hunterName =
    (otherParty.id && String(otherParty.id) !== String(currentUserId) && otherParty.name) || 'your hunter';
  const helperId = bounty?.accepted_by ? String(bounty.accepted_by) : null;
  const helperName = helperId && otherParty.name && String(otherParty.id) !== String(currentUserId) ? otherParty.name : null;
  const helperFirst = firstName(helperName) ?? 'your helper';
  // For the start of a line: the name as it is, or "Your helper".
  const HelperFirst = helperName ? helperFirst : 'Your helper';

  // ── Records the stage needs beyond the lifecycle ─────────────────────────
  const isPoster = role === 'poster';
  const { applicants, failed: applicantsFailed, ready: applicantsReady, reload: reloadApplicants } = usePendingApplicants(
    bounty?.id != null ? String(bounty.id) : null,
    isPoster && bounty?.status === 'open' && applicationCount > 0
  );
  // The lifecycle read is live, so its count moves when someone applies or
  // withdraws. The first count is the list's own first load.
  const countedRef = React.useRef<number | null>(null);
  React.useEffect(() => {
    if (isLoading) return;
    const before = countedRef.current;
    countedRef.current = applicationCount;
    if (before !== null && before > 0 && before !== applicationCount) reloadApplicants();
  }, [isLoading, applicationCount, reloadApplicants]);
  // The count can't show every change: one offer withdrawn as another arrives,
  // or an offer whose own row changed. Those re-read the list too (#1152).
  const showsOffers = isPoster && bounty?.status === 'open' && applicationCount > 0;
  const liveSeenRef = React.useRef(liveChanges);
  React.useEffect(() => {
    if (liveSeenRef.current === liveChanges) return;
    liveSeenRef.current = liveChanges;
    if (showsOffers) reloadApplicants();
  }, [liveChanges, showsOffers, reloadApplicants]);
  // Someone took their offer back (or it expired) while the poster was here.
  const goneOffers = useGoneOffers(applicants, isPoster && bounty?.status === 'open' && !bounty?.accepted_by);
  const { markPassed, setChoosing } = goneOffers;
  const [personIndex, setPersonIndex] = useShownPerson(applicants, goneOffers.leftOnItsOwn);
  const hire = useHireTime(isPoster && helperId && bounty ? String(bounty.id) : null, helperId);
  const hireAt = hire.at;
  const conversation = useJobConversation({
    viewerId: currentUserId,
    otherId: helperId,
    bountyId: bounty?.id ? String(bounty.id) : null,
    enabled: isPoster && !!helperId,
    since: hireAt,
  });
  // Hired and working toward a submission: the stage depends on the hire time,
  // the pair's messages and who else's offers closed (E2E-04/05).
  const hiredWorking = isPoster && !!helperId && bounty?.status === 'in_progress';
  const closedOffers = useClosedOffers(bounty?.id != null ? String(bounty.id) : null, hiredWorking);
  // "The story so far" from the server's event log, on the stages that show
  // it (hired, working, a change asked for, cancelling: describePosterStage).
  const storyShown =
    isPoster && !!helperId && (bounty?.status === 'in_progress' || String(bounty?.status) === 'cancellation_requested');
  // And on a finished, paid job, for its receipt (#1241).
  const hasReceipt =
    isPoster && !!helperId && !bounty?.is_for_honor &&
    (bounty?.status === 'completed' || (String(bounty?.status) === 'archived' && !!(bounty as any)?.completed_at));
  const jobStoryRead = useJobStory(
    bounty?.id != null ? String(bounty.id) : null,
    storyShown || hasReceipt,
    `${bounty?.status ?? ''}:${submission?.status ?? ''}:${(submission as any)?.revision_count ?? ''}`
  );
  // "You chose Ana. Ana is your helper now." until the poster dismisses it.
  const hireBanner = useHireBanner(routeBountyId);
  const refreshWallet = useCallback(async () => {
    if (!session?.access_token) return;
    await refreshFromApi(session.access_token, { silent: true, force: true });
  }, [session?.access_token, refreshFromApi]);
  // E.3: a payment left confirming for this job. Nobody can be chosen until
  // the server says what became of it.
  const { record: unresolvedDeposit, check: checkUnresolvedDeposit, checked: depositChecked } = useUnresolvedDeposit(
    bounty?.id != null ? String(bounty.id) : null,
    isPoster && bounty?.status === 'open',
    (verdict, record) => {
      const name = firstName(record.hunterName) ?? record.hunterName;
      setToast(
        verdict === 'credited'
          ? name === 'this hunter'
            ? 'Your payment is confirmed and in your Bounty balance. You can choose someone now.'
            : `Your payment is confirmed and in your Bounty balance. You can choose ${name} now.`
          : "Your payment didn't go through, and nothing was charged."
      );
      void refreshWallet();
    }
  );
  const shownPerson = personIndex !== null && !unresolvedDeposit ? applicants[personIndex] ?? null : null;
  // "Who offered" links straight to one person.
  const personHandledRef = React.useRef(false);
  React.useEffect(() => {
    if (!personParam || personHandledRef.current || unresolvedDeposit || applicants.length === 0) return;
    personHandledRef.current = true;
    const at = applicants.findIndex((r) => String(r.id) === String(personParam));
    if (at >= 0) setPersonIndex(at);
  }, [personParam, applicants, unresolvedDeposit, setPersonIndex]);
  // The same application_viewed / application_dismissed the job thread reports.
  const { markEngaged } = useApplicationDecisionVisit({
    request: shownPerson,
    enabled: isPoster && !!shownPerson,
    surface: 'workspace_person',
  });
  const expiryPolicy = useRequestExpiryPolicy();

  // ── Has this poster actually been charged? ───────────────────────────────
  // Only asked while the poster can still take the job down (open, nobody
  // hired). It is the same server read the take-down confirmation uses
  // (readOpenJobMoney → planCancelRefund), so the money line, the button
  // label and the confirmation all agree. It reads only; nothing here moves
  // money.
  const checksCharge =
    !!bounty && isPoster && canPosterCancelBounty(bounty) && !bounty.is_for_honor && Number(bounty.amount) > 0;
  const [chargeRead, setChargeRead] = useState<OpenJobCharge | null>(null);
  // Bumped by "Check again" so a failed read can be retried without knowing
  // about pull-to-refresh.
  const [chargeReadAttempt, setChargeReadAttempt] = useState(0);
  React.useEffect(() => {
    if (!checksCharge || !bounty) {
      setChargeRead(null);
      return;
    }
    let cancelled = false;
    // Every re-read starts from "Checking…" rather than showing the previous
    // answer as current: after a hire elsewhere, "You haven't paid" would be stale.
    setChargeRead(null);
    readOpenJobMoney(bounty)
      .then(({ charge }) => {
        if (!cancelled) setChargeRead(charge);
      })
      .catch(() => {
        if (!cancelled) setChargeRead('unknown');
      });
    return () => {
      cancelled = true;
    };
  }, [checksCharge, bounty, chargeReadAttempt]);
  const openJobCharge: OpenJobCharge | null = !checksCharge ? null : chargeRead ?? 'checking';
  const retryChargeRead = useCallback(() => setChargeReadAttempt((n) => n + 1), []);

  // A finished job only asks for a rating the poster hasn't given yet. The
  // stage waits for this answer, so "Send rating" never flashes for a poster
  // who already rated (a failed read counts as an answer: offer the rating).
  const needsRatedCheck = !!bounty && isPoster && bounty.status === 'completed' && !!helperId && !!currentUserId;
  const [ratedCheckedFor, setRatedCheckedFor] = useState<string | null>(null);
  React.useEffect(() => {
    let active = true;
    if (!bounty || !needsRatedCheck || !helperId || !currentUserId) return;
    const id = String(bounty.id);
    ratingsService
      .hasRated(String(currentUserId), id, helperId)
      .then((rated) => {
        if (!active) return;
        setAlreadyRated(!!rated);
        setRatedCheckedFor(id);
      })
      .catch(() => active && setRatedCheckedFor(id));
    return () => {
      active = false;
    };
  }, [bounty, needsRatedCheck, helperId, currentUserId]);
  const ratedReady = !needsRatedCheck || ratedCheckedFor === String(bounty?.id);

  // Editing is only honest while the terms can still legally change: open,
  // nobody hired, and nobody has applied on the current terms yet.
  const canEditTerms = !!bounty && bounty.status === 'open' && !bounty.accepted_by && applicationCount === 0;
  // Once the terms are locked the poster can still add to the description
  // (#1049): dated, under what was there, nothing rewritten.
  const canAddDetails = !canEditTerms && canAddBountyDetails(bounty);

  const explainEditLocked = useCallback(() => {
    if (!bounty) return;
    const { title, message } = describeEditLocked(bounty, applicationCount);
    Alert.alert(title, message);
  }, [bounty, applicationCount]);

  // "Edit" or "Add details": the full editor while the terms can change,
  // the add-only sheet once they can't, and an explanation when neither.
  const openDetailsEditor = useCallback(() => {
    if (canEditTerms) setShowEditModal(true);
    else if (canAddDetails) setShowAddDetails(true);
    else explainEditLocked();
  }, [canEditTerms, canAddDetails, explainEditLocked]);

  const openDetailsEditorFromTop = useCallback(() => {
    if (bounty) trackBountyEditEntry(bounty.id, 'job_page_top_bar');
    openDetailsEditor();
  }, [bounty, openDetailsEditor]);

  // Waits for the bounty so a notification for a bounty that has since been
  // applied to or hired can't open the editor over agreed terms.
  React.useEffect(() => {
    if (openEdit !== 'true' || autoOpenEditHandledRef.current) return;
    if (isLoading || !bounty || role !== 'poster') return;
    autoOpenEditHandledRef.current = true;
    returnAfterEditRef.current = (canEditTerms || canAddDetails) && router.canGoBack();
    openDetailsEditor();
  }, [openEdit, isLoading, bounty, role, openDetailsEditor, canEditTerms, canAddDetails, router]);

  // Edit tapped on the feed, the job sheet or My Jobs opens this page only for
  // its editor, so closing that goes back there (#1354). It waits for the
  // sheet to slide away: iOS can freeze when the page under a modal leaves.
  const leaveAfterEdit = useCallback(
    (savedMessage?: string) => {
      if (!returnAfterEditRef.current) return false;
      returnAfterEditRef.current = false;
      leaveTimerRef.current = setTimeout(() => {
        if (!router.canGoBack()) return;
        router.back();
        if (savedMessage) showToast({ message: savedMessage });
      }, SHEET_SLIDE_MS);
      return true;
    },
    [router]
  );
  React.useEffect(() => () => {
    if (leaveTimerRef.current) clearTimeout(leaveTimerRef.current);
  }, []);

  const reloadAll = useCallback(async () => {
    await refresh();
    reloadApplicants();
    conversation.reload();
    jobStoryRead.reload();
  }, [refresh, reloadApplicants, conversation, jobStoryRead]);

  const onRefresh = useCallback(async () => {
    setIsRefreshing(true);
    try {
      await reloadAll();
    } finally {
      setIsRefreshing(false);
    }
  }, [reloadAll]);

  // Coming back from a chat, the dispute screen or support: re-read quietly so
  // the page doesn't keep showing the state it had when the poster left.
  useRefreshOnFocus(reloadAll);

  const goBack = useCallback(() => {
    if (router.canGoBack()) router.back();
    else router.replace(MY_JOBS_ROUTE as never);
  }, [router]);

  // ── Hiring (D → E): the job thread's accept / reject hooks and pay gate ──
  const [localError, setLocalError] = useState<string | null>(null);
  React.useEffect(() => {
    if (!localError) return;
    Alert.alert('Something went wrong', localError);
    setLocalError(null);
  }, [localError]);
  const { gate: acceptFundingGate, ensureFunded, handleAcceptFailure } = useAcceptFunding();
  const reloadForRequests = useCallback(async () => {
    reloadApplicants();
  }, [reloadApplicants]);
  const { handleAcceptRequest } = useAcceptRequest({
    currentUserId: currentUserId ?? undefined,
    bountyRequests: applicants,
    myBounties: bounty ? [bounty] : [],
    setBountyRequests: noop as any,
    setMyBounties: noop as any,
    setInProgressBounties: noop as any,
    setIsLoading: noop as any,
    setError: setLocalError,
    loadMyBounties: refresh,
    loadInProgress: refresh,
    loadRequestsForMyBounties: reloadForRequests,
    setActiveScreen: () => router.replace(MY_JOBS_ROUTE as never),
    ensureFunded,
    refreshWallet,
    handleAcceptFailure,
    showSuccessAlert: false,
  });
  const { handleRejectRequest } = useRejectRequest({
    bountyRequests: applicants,
    setBountyRequests: noop as any,
    setIsLoading: noop as any,
    setError: setLocalError,
  });

  const openThread = useCallback(
    (withId: string | null) => {
      if (!bounty) return;
      const params: Record<string, string> = { bountyId: String(bounty.id), role: 'poster' };
      if (withId) params.with = withId;
      router.push({ pathname: '/tabs/bounty-thread/[bountyId]', params } as never);
    },
    [bounty, router]
  );

  const chooseApplicant = useCallback(
    async (request: BountyRequestWithDetails) => {
      if (!bounty || busyAction) return;
      const hunterId = String((request as any).hunter_id ?? (request as any).user_id ?? '');
      const name = firstName(request.profile?.username) ?? 'They';
      markEngaged('accept');
      setBusyAction('choose');
      setChoosing(true);
      let hired = false;
      try {
        await handleAcceptRequest(request.id);
        // The banner only follows an accept the server actually recorded, and
        // stays until the poster dismisses it (E2E-05).
        const fresh = await bountyService.getById(String(bounty.id)).catch(() => null);
        if (fresh && String(fresh.accepted_by ?? '') === hunterId) {
          hired = true;
          setPersonIndex(null);
          hireBanner.show(name);
        }
      } finally {
        setBusyAction(null);
        checkUnresolvedDeposit();
        await reloadAll();
        if (!hired) setChoosing(false);
      }
    },
    [bounty, busyAction, handleAcceptRequest, reloadAll, markEngaged, checkUnresolvedDeposit, hireBanner, setPersonIndex, setChoosing]
  );

  const passApplicant = useCallback(
    (request: BountyRequestWithDetails) => {
      const name = firstName(request.profile?.username) ?? 'This person';
      Alert.alert(`Pass on ${name}?`, `${name}'s offer will be declined.`, [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Pass',
          style: 'destructive',
          onPress: async () => {
            markEngaged('decline');
            markPassed(request.id);
            setBusyAction('pass');
            try {
              await handleRejectRequest(request.id);
            } finally {
              setBusyAction(null);
              setPersonIndex((i) => (i === null || applicants.length <= 1 ? null : Math.max(0, Math.min(i, applicants.length - 2))));
              await reloadAll();
            }
          },
        },
      ]);
    },
    [handleRejectRequest, applicants.length, reloadAll, markEngaged, setPersonIndex, markPassed]
  );

  // ── Review and rating (PosterReviewModal) ────────────────────────────────
  // Approving goes through PosterReviewModal's own "If you approve" step and
  // its "Pay Ada $60?" confirmation before approveAndRelease.
  const handleReviewSubmission = useCallback(() => {
    if (!bounty?.accepted_by) {
      Alert.alert('No hunter yet', 'There is no submitted work to review on this bounty.');
      return;
    }
    setReviewStartsOnRating(false);
    setShowReview(true);
  }, [bounty?.accepted_by]);

  // "Send rating" opens the rating step of the same modal with the stars
  // already chosen. A poster who already rated this helper is told so.
  const handleLeaveReview = useCallback(async () => {
    if (!bounty) return;
    const hunterId = bounty.accepted_by ? String(bounty.accepted_by) : otherParty.id;
    if (!hunterId || !currentUserId) {
      Alert.alert("Couldn't open the review", "We couldn't tell who did this job. Pull down to refresh, then try again.");
      return;
    }
    setBusyAction('send_rating');
    let rated: boolean;
    try {
      rated = await ratingsService.hasRated(String(currentUserId), String(bounty.id), hunterId);
    } catch {
      Alert.alert("Couldn't open the review", 'Check your connection and try again.');
      return;
    } finally {
      setBusyAction(null);
    }
    if (rated) {
      setAlreadyRated(true);
      Alert.alert('Already reviewed', `You've already left a review for ${hunterName}. Thank you!`);
      return;
    }
    setReviewStartsOnRating(true);
    setShowReview(true);
  }, [bounty, otherParty.id, currentUserId, hunterName]);

  const closeReview = useCallback(() => {
    setShowReview(false);
    setReviewStartsOnRating(false);
  }, []);

  // A rating_reminder lands here with ?openReview=true: once the bounty is
  // loaded and rating is actually the thing to do, open the rating step.
  React.useEffect(() => {
    if (openReview !== 'true' || autoOpenReviewHandledRef.current) return;
    if (isLoading || !bounty || role !== 'poster' || !state) return;
    autoOpenReviewHandledRef.current = true;
    const offersReview =
      state.primaryAction?.key === 'leave_review' || state.secondaryActions.some((a) => a.key === 'leave_review');
    if (offersReview) void handleLeaveReview();
  }, [openReview, isLoading, bounty, role, state, handleLeaveReview]);

  // ── Edit ─────────────────────────────────────────────────────────────────
  const handleSaveEdit = useCallback(
    async (updates: Partial<Bounty>) => {
      if (updates.requirements_payload !== undefined) {
        if (!bounty) throw new Error('No posting selected');
        await saveStructuredBountyEdit(bounty.id, updates);
        editSavedRef.current = true;
        setShowEditModal(false);
        await refresh();
        return;
      }
      if (!bounty) throw new Error('No posting selected');
      // A hunter applying mid-edit must not have the terms changed underneath
      // them — re-checked against the live request rows, not a stale count.
      // Both refusals throw, so the edit modal shows why inline and stays
      // open with the edits; returning here closed it as if it had saved.
      let pending: unknown[] | null = null;
      try {
        pending = await bountyRequestService.getAll({ bountyId: String(bounty.id), status: 'pending' });
      } catch (checkErr) {
        throw new BountyUpdateError(
          "Your changes weren't saved. We couldn't check for new applications. Check your connection and try again.",
          'offer_check_failed',
          String((checkErr as Error)?.message ?? checkErr)
        );
      }
      if (pending && pending.length > 0) {
        throw new BountyUpdateError(
          "A hunter applied while you were editing, so the terms are locked. Your changes weren't saved. Review the applications instead.",
          'terms_locked',
          'pending offer exists'
        );
      }
      // A refusal throws a BountyUpdateError whose message says why in plain
      // words; letting it reach the edit modal shows it inline (SBA-10).
      await bountyService.update(bounty.id, updates);
      editSavedRef.current = true;
      setShowEditModal(false);
      await refresh();
    },
    [bounty, refresh]
  );

  // The form calls this after a save too.
  const closeEditor = useCallback(() => {
    setShowEditModal(false);
    leaveAfterEdit(editSavedRef.current ? 'Your changes are saved.' : undefined);
    editSavedRef.current = false;
  }, [leaveAfterEdit]);

  // A refusal throws; the sheet shows its message and stays open.
  const handleAddDetails = useCallback(
    async (text: string) => {
      if (!bounty) return;
      await addBountyDetails(bounty.id, text);
      setShowAddDetails(false);
      if (leaveAfterEdit('Added to your job details.')) return;
      setDetailsOpen(true);
      setToast('Added to your job details.');
      await refresh();
    },
    [bounty, refresh, leaveAfterEdit]
  );

  // ── J.4: take this job down (nobody chosen) ──────────────────────────────
  // The same refund-then-delete path as My Jobs (lib/services/bounty-cancel-refund.ts).
  const runCancel = useCallback(
    async (target: Bounty, plan: CancelRefundPlan) => {
      if (cancellingRef.current) return;
      cancellingRef.current = true;
      setBusyAction('delete');
      try {
        const resolvedPlan = await cancelAndRefundBounty(target, { refundEscrow }, plan);
        markBountyRemovedLocally(target.id);
        const doneTitle = resolvedPlan.destination ? 'Bounty cancelled' : 'Job taken down';
        Alert.alert(doneTitle, describeCancelRefundDone(resolvedPlan), [{ text: 'OK', onPress: goBack }]);
      } catch (err) {
        if (err instanceof BountyRefundFailedError) {
          Alert.alert(
            'Refund failed',
            "We couldn't refund the money held for this bounty, so it is still live and nothing was lost. Try again, or contact support."
          );
        } else if (plan.destination) {
          Alert.alert("Couldn't take the bounty down", 'Your refund went through, but the bounty is still listed. Pull to refresh and try again.');
          void refresh();
        } else {
          const friendly = getUserFriendlyError(err);
          Alert.alert(friendly.title, friendly.message);
        }
      } finally {
        cancellingRef.current = false;
        setBusyAction(null);
      }
    },
    [refundEscrow, goBack, refresh]
  );

  // A quick second tap must not start a second money read and stack a second
  // confirmation behind the first.
  const takeDownCheckRef = React.useRef(false);
  const handleCancelAndRefund = useCallback(async () => {
    if (!bounty || !canPosterCancelBounty(bounty) || cancellingRef.current || takeDownCheckRef.current) return;
    takeDownCheckRef.current = true;
    setBusyAction('delete');
    // Re-read on every tap: the take-down acts on this fresh plan, never on
    // what the screen showed when it loaded.
    let plan: CancelRefundPlan;
    let charge: OpenJobCharge;
    try {
      ({ plan, charge } = await readOpenJobMoney(bounty));
    } catch {
      setBusyAction(null);
      takeDownCheckRef.current = false;
      Alert.alert(
        "Can't take this job down right now",
        "We couldn't check what's been paid for this job, so nothing was changed. Check your connection and try again."
      );
      return;
    }
    setBusyAction(null);
    // The confirmation below is modal, so the guard can drop once it shows.
    takeDownCheckRef.current = false;
    const copy = describeTakeDown(bounty, plan, charge, applicants.length);
    askConfirm({ ...copy, onConfirm: () => void runCancel(bounty, plan) });
  }, [bounty, runCancel, askConfirm, applicants.length]);

  // ── Redirect rather than dead-end a non-poster ────────────────────────────
  React.useEffect(() => {
    if (isAuthLoading || isLoading || !bounty || !routeBountyId) return;
    if (role === 'poster') return;
    if (role === 'hunter') {
      router.replace({ pathname: '/in-progress/[bountyId]/hunter', params: { bountyId: routeBountyId } } as never);
    } else {
      router.replace({ pathname: '/bounty/[id]/public', params: { id: routeBountyId } } as never);
    }
  }, [isAuthLoading, isLoading, bounty, role, routeBountyId, router]);

  // ── The stage ────────────────────────────────────────────────────────────
  // Approved and paying: after PAYING_SLOW_AFTER_MS without the job reading
  // back finished, the stage says "We're confirming the payment".
  const payingSlow = usePayingSlow(!!state?.paying, routeBountyId);

  // E2E-01: the stage is shown only once every read it depends on is in: the
  // lifecycle snapshot (job, offers count, submission, helper, dispute,
  // cancellation), the offer list "See each person" opens, whether a payment
  // is still confirming (E.3), and whether this poster already rated. After
  // the first time, refetches keep the stage on screen (the lifecycle refuses
  // backward reads), so the page never drops back to the loader.
  // A hired job also waits for the hire time, the pair's messages and the
  // closed offers, so "hired", "working" and "silent" are never guessed.
  const hiredReady = !hiredWorking || (hire.loaded && conversation.loaded && closedOffers.ready);
  // And for the story's read, so it never paints one version and changes
  // under the reader. A finished job doesn't wait for its receipt.
  const storyReady = !storyShown || jobStoryRead.status !== 'loading';
  const stageReady =
    !isAuthLoading &&
    !isLoading &&
    !!bounty &&
    !!state &&
    applicantsReady &&
    (!isPoster || depositChecked) &&
    ratedReady &&
    hiredReady &&
    storyReady &&
    hireBanner.ready;

  // Hired, nothing sent yet: hired / working / silent, from the helper's own
  // messages only (system cards and the poster's messages don't count).
  const hiredPhase = useMemo(() => {
    if (!hiredWorking || !hire.loaded || !conversation.loaded || !conversation.messagesKnown) return null;
    const result = resolveHiredPhase({
      hiredAt: hireAt,
      helperLastMessageAt: lastPersonMessageAt(conversation.messages, helperId),
      thresholdHours: FOCUS_POLICY.silenceThresholdHours,
      now: new Date(),
    });
    // No hire time (a failed read): no phase, rather than one guessed from messages.
    if (!result) return null;
    return { ...result, hiredAt: hireAt, othersClosed: closedOffers.names };
  }, [hiredWorking, hire.loaded, conversation.loaded, conversation.messagesKnown, conversation.messages, hireAt, helperId, closedOffers.names]);
  const stageShownForRef = React.useRef<string | null>(null);
  if (stageReady && routeBountyId) stageShownForRef.current = routeBountyId;
  const showStage = stageReady || (!!bounty && stageShownForRef.current === routeBountyId);

  const view = useMemo(() => {
    if (!bounty || !state) return null;
    return jobStage('poster', {
      bounty: bounty as any,
      lifecycle: state,
      helperName,
      applicantCount: applicationCount,
      submission,
      hasDispute,
      disputeOpenedByViewer: dispute?.initiatorId ? String(dispute.initiatorId) === String(currentUserId) : null,
      cancellation: cancellation
        ? {
            requesterType: cancellation.requesterType,
            reason: cancellation.reason,
            refundAmount: cancellation.refundAmount ?? null,
            refundPercentage: cancellation.refundPercentage ?? null,
          }
        : null,
      openJobCharge,
      // Null until the phase's reads are in: jobStage then says "hired",
      // never "working" (E2E-05).
      hired: hiredPhase,
      hiredAt: hireAt,
      paymentConfirmingFor: unresolvedDeposit?.hunterName ?? null,
      justPosted: posted === '1' || posted === 'true',
      expiryHours: expiryPolicy.expiryHours,
      canRate: !alreadyRated && !ratingOfferedHere,
      payingSlow,
    }).view;
  }, [
    bounty,
    state,
    helperName,
    applicationCount,
    submission,
    hasDispute,
    dispute,
    cancellation,
    currentUserId,
    openJobCharge,
    hiredPhase,
    hireAt,
    unresolvedDeposit,
    posted,
    expiryPolicy.expiryHours,
    alreadyRated,
    ratingOfferedHere,
    payingSlow,
  ]);

  // job_workspace_viewed: once per stage each time the page is opened, so a
  // stage changing under the reader (someone applies) counts as a new view.
  const viewedStagesRef = React.useRef<Set<string>>(new Set());
  const shownScreenId = showStage && isPoster ? view?.screenId ?? null : null;
  React.useEffect(() => {
    if (!shownScreenId || !routeBountyId || viewedStagesRef.current.has(shownScreenId)) return;
    viewedStagesRef.current.add(shownScreenId);
    trackJobWorkspaceViewed({
      bountyId: routeBountyId,
      side: 'posted',
      screenId: shownScreenId,
      justPosted: posted === '1' || posted === 'true',
    });
  }, [shownScreenId, routeBountyId, posted]);

  const handleAction = useCallback(
    async (key: PosterActionKey) => {
      if (!bounty || !routeBountyId || !view) return;
      if (view.primary?.key === key) {
        trackWorkspacePrimaryTapped({ bountyId: routeBountyId, side: 'posted', screenId: view.screenId, action: key });
      }
      switch (key) {
        case 'done':
          // Straight from the composer, My Jobs is already underneath
          // (app/tabs/need-help-screen.tsx), on this bounty.
        case 'keep_waiting':
        case 'skip_rating':
          goBack();
          return;
        case 'back_to_jobs':
          // Says "Back to My Jobs", so it goes there even when the page was
          // opened from somewhere else (a notification, the feed), as on the
          // hunter side.
          router.replace(MY_JOBS_ROUTE as never);
          return;
        case 'add_details':
        case 'change_time':
          openDetailsEditor();
          return;
        case 'see_people':
          setPersonIndex(0);
          return;
        case 'message':
          openThread(helperId);
          return;
        case 'report_no_reply':
          router.push({ pathname: '/bounty/[id]/dispute', params: { id: routeBountyId, reason: 'hunter_unresponsive' } } as never);
          return;
        case 'review_work':
          handleReviewSubmission();
          return;
        case 'send_rating':
          await handleLeaveReview();
          return;
        case 'respond_cancellation':
          router.push({ pathname: '/bounty/[id]/cancellation-response', params: { id: routeBountyId } } as never);
          return;
        case 'see_report':
          if (disputeId) router.push(`/dispute/${disputeId}` as never);
          else router.push({ pathname: '/bounty/[id]/dispute', params: { id: routeBountyId } } as never);
          return;
        case 'repost':
          router.push(POST_BOUNTY_ROUTE as never);
          return;
        case 'repost_this':
          await repostBounty(currentUserId ?? undefined, bounty, {
            // Only someone who finished the job, and only by name: "Tell your
            // helper" would leave the poster guessing who hears about it.
            pastHelper:
              bounty.status === 'completed' && helperId && helperName
                ? { id: helperId, name: helperFirst }
                : null,
            openComposer: () => router.push(POST_BOUNTY_ROUTE as never),
          });
          return;
      }
    },
    [
      bounty,
      routeBountyId,
      view,
      goBack,
      openDetailsEditor,
      openThread,
      helperId,
      helperName,
      helperFirst,
      currentUserId,
      handleReviewSubmission,
      handleLeaveReview,
      router,
      disputeId,
      setPersonIndex,
    ]
  );

  // The lifecycle's support action: the real support form (not
  // /tabs/need-help-screen, which is the Post-a-Bounty composer), with this
  // job attached. Help's "Talk to a person at Bounty" lands here.
  const lifecycleHandlers = useMemo(
    () => ({
      contact_support: () =>
        router.push({
          pathname: '/support/contact',
          params: { entry: 'job_poster', bountyId: routeBountyId, bountyTitle: bounty?.title ?? '' },
        } as never),
    }),
    [router, routeBountyId, bounty?.title]
  );

  const onHelpOption = useCallback(
    (option: HelpOptionSpec) => {
      if (!bounty || !routeBountyId) return;
      setHelpOpen(false);
      switch (option.target) {
        case 'thread':
          openThread(helperId);
          return;
        case 'dispute':
          router.push({ pathname: '/bounty/[id]/dispute', params: { id: routeBountyId, ...(option.reason ? { reason: option.reason } : {}) } } as never);
          return;
        default:
          lifecycleHandlers.contact_support();
      }
    },
    [bounty, routeBountyId, openThread, helperId, router, lifecycleHandlers]
  );

  // Call the hired helper from the phone's own dialer. The server decides
  // when (hired, working, money held); no button before that.
  const call = useCallLauncher({
    bountyId: routeBountyId,
    otherUserId: helperId,
    otherName: helperName ? helperFirst : 'your helper',
    jobTitle: bounty?.title ?? null,
    refreshKey: callRefreshKey(bounty, hasDispute),
    jobStatus: bounty?.status ?? null,
    hiredAt: hire.at,
    onMessage: () => openThread(helperId),
  });

  // ── States ────────────────────────────────────────────────────────────────
  // One shape for every wait here, so going from one to the next is invisible.
  const loadingPage = (
    <JobWorkspaceSkeleton topBar={<WorkspaceTopBar onBack={goBack} />} label="Loading your job" />
  );
  const renderScreen = () => {
  if (isAuthLoading || (isLoading && !bounty)) {
    return loadingPage;
  }

  if (notFound) {
    return (
      <NotFoundScreen
        title="This bounty is gone"
        message="It was deleted, or the link points somewhere that no longer exists. Your other postings are unaffected."
        icon="search-off"
        actionText="Back to My Jobs"
        onAction={goBack}
      />
    );
  }

  if (error || !bounty) {
    return (
      <SafeAreaView style={s.centered}>
        <NoteBox
          tone="e"
          icon="cloud-off"
          title={"Couldn't load this job"}
          text="You're offline or the connection dropped."
          text2="Nothing about the job has changed."
        />
        <PosterButton label="Try again" icon="refresh" onPress={onRefresh} />
        <PosterButton kind="text" label="Go back" onPress={goBack} />
      </SafeAreaView>
    );
  }

  // Redirect in flight for a non-poster — don't paint a poster's workspace.
  if (role !== 'poster' || !state || !view) {
    return loadingPage;
  }

  // Still waiting on a read the stage depends on: the same loader, and
  // nothing that offers an action.
  if (!showStage) {
    return loadingPage;
  }

  const icon = getBountyCategoryIcon(bounty.category) as IconName;
  const coverUri = getBountyCoverUri(bounty.attachments_json);
  const meta = posterHeaderMeta({ bounty: bounty as any, helperName });
  const side = worksBothSides ? 'posted' : null;
  const working = bounty.status === 'in_progress' || bounty.status === 'cancellation_requested';
  const helpOptions = getHelpOptions({
    side: 'posted',
    otherName: helperName ? helperFirst : null,
    working: working && !!helperId,
    workSubmitted: submission?.status === 'pending',
    disputeOpen: hasDispute,
  });
  const heldAmount = bounty.is_for_honor ? null : formatJobAmount(bounty.amount);
  const cancelLabel = openJobCharge === 'held' ? 'Cancel and refund' : 'Take this job down';
  const addDetailsItem: OtherOption = {
    key: 'add_details',
    label: 'Add details',
    icon: 'post-add',
    onPress: () => setShowAddDetails(true),
  };
  const moreItems: OtherOption[] = canPosterCancelBounty(bounty)
    ? [
        canAddDetails
          ? addDetailsItem
          : {
              key: 'edit',
              label: 'Edit job details',
              icon: canEditTerms ? 'edit' : 'lock-outline',
              onPress: canEditTerms ? () => setShowEditModal(true) : explainEditLocked,
              disabledReason: canEditTerms ? undefined : 'Explains why the details are locked',
            },
        {
          key: 'take_down',
          label: cancelLabel,
          icon: 'delete-outline',
          danger: true,
          busy: busyAction === 'delete',
          onPress: () => void handleCancelAndRefund(),
        },
      ]
    : canAddDetails
      ? [addDetailsItem]
      : [];

  // ── D: one person at a time ──────────────────────────────────────────────
  const person = shownPerson;
  let personScreen: React.ReactNode = null;
  if (person && personIndex !== null) {
    const personView = describeApplicant(person, {
      index: personIndex,
      total: applicants.length,
      verified: profileIdVerified(person.profile as any),
      online: bounty.work_type === 'online',
    });
    const busy = busyAction === 'choose' || busyAction === 'pass';
    personScreen = (
      <WorkspaceLayout
        testID="poster-person-view"
        topBar={<WorkspaceTopBar onBack={() => setPersonIndex(null)} backLabel="Your job" onHelp={() => setHelpOpen(true)} />}
        footer={
          <PinnedFooter>
            {/* Buttons, never a swipe: ask and next stay pinned with choose so
                the poster never scrolls to find them; previous sits in the body. */}
            <View style={s.personNav}>
              <PosterButton
                kind="secondary"
                // The name is the headline right above; with it, a username
                // like "shoal_hunter_19" wrapped this half-width button to
                // three lines (golden-path experience audit 2026-12-11).
                label="Ask a question"
                accessibilityLabel={`Ask ${personView.first} a question`}
                onPress={() => {
                  markEngaged('message');
                  openThread(String((person as any).hunter_id ?? ''));
                }}
                style={s.flex}
                testID="person-ask"
              />
              <PosterButton
                kind="neutral"
                label="Next person"
                trailingIcon="chevron-right"
                disabled={personIndex >= applicants.length - 1}
                onPress={() => setPersonIndex(Math.min(applicants.length - 1, personIndex + 1))}
                style={s.flex}
                testID="person-next"
              />
            </View>
            <PosterButton
              label={`Choose ${personView.first}`}
              loading={busyAction === 'choose'}
              loadingLabel={`Choosing ${personView.first}`}
              disabled={busy}
              onPress={() => {
                trackWorkspacePrimaryTapped({ bountyId: String(bounty.id), side: 'posted', screenId: 'D', action: 'choose' });
                void chooseApplicant(person);
              }}
              testID="person-choose"
            />
            <PosterButton kind="muted" label="Not this time" disabled={busy} onPress={() => passApplicant(person)} testID="person-pass" />
          </PinnedFooter>
        }
      >
        <WorkspaceHeader
          hideTopBar
          onBack={() => setPersonIndex(null)}
          backLabel="Your job"
          onHelp={() => setHelpOpen(true)}
          icon={icon}
          coverUri={coverUri}
          title={bounty.title}
          meta={meta}
          side={side}
          step={2}
          stage={personView.stage}
        />
        <PeopleStrip
          label="WHO OFFERED"
          people={applicants.map((r) => ({ key: String(r.id), name: firstName(r.profile?.username) ?? 'Someone', avatarUri: r.profile?.avatar ?? null }))}
          selectedKey={String(person.id)}
          labelOnly={applicants.length === 1}
          onSelect={(chosen) => setPersonIndex(Math.max(0, applicants.findIndex((r) => String(r.id) === chosen.key)))}
        />
        <ApplicantProfile
          name={personView.name}
          avatarUri={person.profile?.avatar ?? null}
          since={personView.since}
          note={personView.note}
          facts={personView.facts.map((f) => ({ icon: f.icon as IconName, text: f.text, muted: f.muted, kind: f.kind }))}
        />
        {personIndex > 0 ? (
          <PosterButton
            kind="text"
            icon="chevron-left"
            label="Previous person"
            onPress={() => setPersonIndex(Math.max(0, personIndex - 1))}
            testID="person-previous"
          />
        ) : null}
        <HelpSheet
          visible={helpOpen}
          onClose={() => setHelpOpen(false)}
          subtitle={null}
          options={helpOptions.map((o) => ({ ...o, icon: o.icon as IconName, onPress: () => onHelpOption(o) }))}
          onTalkToPerson={() => onHelpOption({ key: 'other', icon: 'help-outline', text: '', tone: 'i', target: 'support' })}
        />
      </WorkspaceLayout>
    );
  }

  // ── Every other stage ────────────────────────────────────────────────────
  const proofPhotos = (Array.isArray(submission?.proof_items) ? submission!.proof_items : [])
    .filter((item: any) => item?.type === 'image')
    .map((item: any, i: number) => ({
      key: String(item.id ?? i),
      uri: item.url || item.remoteUri || item.uri || null,
      label: item.name || `Photo ${i + 1}`,
      onPress: handleReviewSubmission,
    }));
  // From the server's event log (get_job_story); the job's own timestamps
  // only if that read failed.
  const story = jobStory({
    status: jobStoryRead.status,
    side: 'poster',
    rows: jobStoryRead.rows,
    otherName: helperName,
    firstTalk: conversation.firstTalk,
    fallback: {
      postedAt: bounty.created_at,
      hiredAt: hireAt,
      paidOnHire: bounty.is_for_honor || bounty.funding_mode === 'at_post' ? null : bounty.amount,
    },
  });
  const lastMessage = conversation.lastFromOther;
  const receipt =
    hasReceipt && view.stageKey === 'finished' && jobStoryRead.status === 'ready'
      ? jobReceipt({ bounty, rows: jobStoryRead.rows, helperName })
      : null;

  const workspace = (
    <WorkspaceLayout
      refreshing={isRefreshing}
      onRefresh={onRefresh}
      testID="poster-workspace"
      topBar={
        <WorkspaceTopBar
          onBack={goBack}
          onHelp={() => setHelpOpen(true)}
          // Editing used to sit under "Other options" at the bottom; it's at
          // the top now, with the same rules (openDetailsEditor).
          onEdit={canEditTerms || canAddDetails ? openDetailsEditorFromTop : undefined}
          editLabel={canEditTerms ? 'Edit' : 'Add details'}
        />
      }
      footer={
        <StageFooter
          primary={view.primary}
          secondary={view.secondary}
          onAction={(key) => void handleAction(key)}
          busyKey={busyAction && busyAction !== 'delete' && busyAction !== 'choose' && busyAction !== 'pass' ? busyAction : null}
          inlineSecondaryAtLargeText
        />
      }
    >
      <WorkspaceHeader
        hideTopBar
        onBack={goBack}
        onHelp={() => setHelpOpen(true)}
        icon={icon}
        coverUri={coverUri}
        title={bounty.title}
        meta={meta}
        side={side}
        step={view.step}
        stage={view.stage}
      />
      {hireBanner.name && bounty.accepted_by && view.step <= JOB_STEP.working ? (
        // E2E-05: stays until dismissed (across reloads), unlike the toast —
        // but only while it's news. Once the work is in or the job is done,
        // "X is your helper now" sat above "X says the job is done" and
        // "Done. Released to X" (golden-path experience audit 2026-12-11).
        <View style={s.hireBanner} testID="hire-banner">
          <NoteBox
            tone="g"
            icon="check-circle"
            title={`You chose ${hireBanner.name}.`}
            text={`${hireBanner.name} is your helper now.`}
          />
          <PosterButton
            kind="text"
            label="OK, got it"
            accessibilityLabel={`Dismiss: you chose ${hireBanner.name}`}
            onPress={hireBanner.dismiss}
            testID="hire-banner-dismiss"
          />
        </View>
      ) : null}
      {toast ? <StageToast text={toast} onHide={() => setToast(null)} /> : null}
      {goneOffers.note ? <StageToast text={goneOffers.note} icon="info-outline" onHide={goneOffers.clear} /> : null}

      <FourQuestions
        now={view.now}
        // While people are offering, who offered says it all.
        means={view.stageKey === 'choosing' ? null : view.means}
        money={view.money}
        after={view.after}
        moneyTestID="bounty-payment-state"
        // Who offered sits right under "1 person wants to help.", before what it means.
        underNow={
          view.show.peopleStrip && applicants.length > 0 ? (
            <PeopleStrip
              label="WHO OFFERED"
              people={applicants.map((r) => ({ key: String(r.id), name: firstName(r.profile?.username) ?? 'Someone', avatarUri: r.profile?.avatar ?? null }))}
              onSelect={(chosen) => setPersonIndex(Math.max(0, applicants.findIndex((r) => String(r.id) === chosen.key)))}
            />
          ) : null
        }
      />
      {receipt ? <JobReceiptRow receipt={receipt} /> : null}
      {/* #1078: change the reward right here while nobody is chosen; the
          sheet says why when it can't (money already held, offers pending). */}
      {isPoster && bounty.status === 'open' && !bounty.accepted_by && !bounty.is_for_honor ? (
        <RewardRow
          bountyId={String(bounty.id)}
          amount={Number(bounty.amount) || 0}
          onChanged={(next) => {
            setSavedReward({ amount: next, over: loadedBounty?.updated_at ?? null });
            setToast(describeRewardSaved(next));
            void refresh();
          }}
        />
      ) : null}
      <StageInlineActions
        secondary={view.secondary}
        onAction={(key) => void handleAction(key)}
        busyKey={busyAction && busyAction !== 'delete' && busyAction !== 'choose' && busyAction !== 'pass' ? busyAction : null}
      />

      {/* E2E-17: the same deadline the helper sees, only while FOCUS_POLICY.reviewWindow is set. */}
      {view.show.deadline ? <NoteBox tone="i" icon="schedule" text={view.show.deadline} testID="review-deadline" /> : null}

      {view.show.helperIdLine && helperName && typeof otherParty.idVerified === 'boolean' ? (
        <IdCheckLine name={helperName} verified={otherParty.idVerified} />
      ) : null}

      {helperId && call.canShow ? (
        <CallButton variant="full" otherName={helperName ? helperFirst : 'your helper'} onPress={() => call.open('job_page')} testID="poster-call-helper" />
      ) : null}
      {call.element}

      {view.show.checkPaymentAgain ? (
        <PosterButton
          kind="text"
          icon="refresh"
          label="Check again"
          accessibilityLabel="Check payment again"
          onPress={retryChargeRead}
          testID="bounty-payment-retry"
        />
      ) : null}

      {applicantsFailed ? (
        <View style={s.applicantError} testID="applicant-load-error">
          <NoteBox
            tone="e"
            icon="wifi-off"
            title="We couldn't refresh the offers"
            text="Your last loaded list is still here. Check your connection and try again."
          />
          <PosterButton kind="text" icon="refresh" label="Try again" onPress={reloadApplicants} />
        </View>
      ) : null}

      {view.show.offersCloseNote ? <Text style={s.smallMuted}>{view.show.offersCloseNote}</Text> : null}

      {view.show.lastMessage && lastMessage ? (
        <NoteBox
          tone="n"
          icon="format-quote"
          title={`${HelperFirst}'s last message · ${[formatJobDay(lastMessage.at), formatClock(lastMessage.at)].filter(Boolean).join(' ')}`}
          text={`“${lastMessage.text}”`}
          testID="last-helper-message"
        />
      ) : null}
      {view.show.story ? <StorySoFar items={story} /> : null}

      {view.screenId === 'H' && submission?.message ? (
        // The helper's own note, as the handoff's review screen (I) shows it.
        <NoteBox tone="n" title={`${HelperFirst}'s note`} text={`“${submission.message}”`} testID="submitted-note" />
      ) : null}
      {view.show.proofPhotos && proofPhotos.length > 0 ? <ProofPhotos items={proofPhotos} cols={3} height={104} /> : null}

      {view.show.rating ? (
        <>
          <Text style={s.h2} accessibilityRole="header">{`How did ${helperFirst} do? (optional)`}</Text>
          <StarRating value={stars} onChange={setStars} />
        </>
      ) : null}

      {working && helperId ? (
        <Text style={s.smallMuted} testID="bounty-manage-locked">
          {/* True in every hired stage (hired, working, silent): never "working on this" before they are. */}
          {canAddDetails
            ? `${HelperFirst} is your helper on this job, so its price, place and time can't change, and it can't be taken down. You can still add details. If something's wrong, tap Help.`
            : `${HelperFirst} is your helper on this job, so it can't be edited or taken down. If something's wrong, tap Help.`}
        </Text>
      ) : null}
      {moreItems.length > 0 ? (
        <OtherOptions items={moreItems} initiallyOpen={view.moreOpen} testID="bounty-manage-actions" />
      ) : null}

      <JobDetails
        open={detailsOpen}
        onToggle={() => setDetailsOpen((v) => !v)}
        description={bounty.description ?? ''}
        rows={[
          locationText ? { icon: 'place' as IconName, text: locationText } : null,
          jobWhen ? { icon: 'schedule' as IconName, text: jobWhen } : null,
          bounty.skills_required ? { icon: 'build' as IconName, text: bounty.skills_required } : null,
          formatCategoryLabel((bounty as any).category) ? { icon: 'local-offer' as IconName, text: formatCategoryLabel((bounty as any).category) as string } : null,
          bounty.work_type ? { icon: (bounty.work_type === 'online' ? 'computer' : 'person-pin') as IconName, text: bounty.work_type === 'online' ? 'Online' : 'In person' } : null,
        ].filter((r): r is { icon: IconName; text: string } => !!r)}
        onShare={() =>
          shareBounty({
            id: bounty.id,
            title: bounty.title,
            amount: bounty.amount,
            isForHonor: bounty.is_for_honor,
            description: bounty.description,
            category: bounty.category,
            location: bounty.location,
          })
        }
        palette={p}
      />

      {showEditModal && (
        <EditPostingModal visible={showEditModal} bounty={bounty} onClose={closeEditor} onSave={handleSaveEdit} />
      )}
      {canAddDetails ? (
        <AddDetailsSheet
          visible={showAddDetails}
          currentDescription={bounty.description}
          hired={!!helperId}
          onClose={() => {
            setShowAddDetails(false);
            leaveAfterEdit();
          }}
          onSave={handleAddDetails}
        />
      ) : null}

      {!!bounty.accepted_by && (
        <PosterReviewModal
          visible={showReview}
          bountyId={String(bounty.id)}
          hunterId={String(bounty.accepted_by)}
          hunterName={hunterName}
          bountyAmount={Number(bounty.amount) || 0}
          isForHonor={!!bounty.is_for_honor}
          architecture={isV3Bounty(bounty as any) ? 'v3' : isPhase2Bounty(bounty as any) ? 'v2' : 'v1'}
          startOnRating={reviewStartsOnRating}
          initialRating={stars || undefined}
          // Re-read on any close: after a release that didn't confirm, the
          // modal tells the poster to check this page.
          onClose={() => {
            closeReview();
            void reloadAll();
          }}
          onComplete={(outcome) => {
            if (outcome?.ratingOffered) setRatingOfferedHere(true);
            closeReview();
            void reloadAll();
          }}
        />
      )}

      <HelpSheet
        visible={helpOpen && !personScreen}
        onClose={() => setHelpOpen(false)}
        subtitle={helpSubtitle({ side: 'posted', otherName: helperName ? helperFirst : null, working: working && !!helperId, heldAmount })}
        options={helpOptions.map((o) => ({ ...o, icon: o.icon as IconName, onPress: () => onHelpOption(o) }))}
        onTalkToPerson={() => onHelpOption({ key: 'other', icon: 'help-outline', text: '', tone: 'i', target: 'support' })}
      />
      {confirmDialog}
    </WorkspaceLayout>
  );
  return <PushTransition base={workspace} top={personScreen} startOpen={!!personParam} slideOut />;
  };

  // The hire step slides in over the screen it came from, which stays mounted
  // underneath. Hosted here, outside renderScreen, so nothing that screen does
  // (a reload, a new stage) can remount the gate mid-payment.
  return (
    <PushTransition
      base={renderScreen()}
      top={
        acceptFundingGate.active ? (
          <AcceptFundingGate
            hostSlides
            gate={acceptFundingGate}
            otherApplicantNames={applicants
              .filter((r) => personIndex === null || r.id !== applicants[personIndex]?.id)
              .map((r) => r.profile?.username ?? '')
              .filter(Boolean)}
            onLeavePending={() => router.replace(MY_JOBS_ROUTE as never)}
            quickConfirm={
              bounty
                ? {
                    jobTitle: bounty.title,
                    jobIcon: getBountyCategoryIcon(bounty.category),
                    sub: shownPerson
                      ? describeApplicantBrief(
                          describeApplicant(shownPerson, { index: 0, total: 1, online: bounty.work_type === 'online' })
                        )
                      : null,
                  }
                : undefined
            }
          />
        ) : null
      }
    />
  );
}

/** The job's own details, collapsed: description, place, timing, skills, and Share. */
function JobDetails({
  open,
  onToggle,
  description,
  rows,
  onShare,
  palette: p,
}: {
  open: boolean;
  onToggle: () => void;
  description: string;
  rows: { icon: IconName; text: string }[];
  onShare: () => void;
  palette: PosterPalette;
}) {
  const s = useMemo(() => makeStyles(p), [p]);
  return (
    <View style={s.details}>
      <TouchableOpacity
        onPress={onToggle}
        style={s.detailsToggle}
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel="Job details"
        testID="job-details-toggle"
      >
        <Text style={s.detailsLabel}>Job details</Text>
        <MaterialIcons name={open ? 'expand-less' : 'expand-more'} size={24} color={p.ink2} />
      </TouchableOpacity>
      {open ? (
        <View style={s.detailsBody}>
          <Text style={description ? s.detailsText : s.detailsMuted}>{description || 'No description was added to this job.'}</Text>
          {rows.map((row) => (
            <View key={row.text} style={s.detailRow}>
              <MaterialIcons name={row.icon} size={18} color={p.gt} />
              <Text style={s.detailsMuted}>{row.text}</Text>
            </View>
          ))}
          <PosterButton kind="text" icon="share" label="Share this job" onPress={onShare} />
        </View>
      ) : null}
    </View>
  );
}

/**
 * Why "Edit job details" won't open, and what to do instead. Applicants judged
 * the job on its current terms, and a hired helper agreed to them, so neither
 * is changed underneath them.
 */
function describeEditLocked(
  bounty: Pick<Bounty, 'status'> & { accepted_by?: unknown; is_for_honor?: boolean | null; funding_mode?: string | null },
  applicationCount: number
): { title: string; message: string } {
  if (bounty.status === 'open' && !bounty.accepted_by && applicationCount > 0) {
    const who = applicationCount === 1 ? 'A hunter has' : `${applicationCount} hunters have`;
    // Only where the Reward line is shown and can rise: not honor jobs, and
    // not jobs paid for at posting (their money is already held).
    const canRaise = !bounty.is_for_honor && bounty.funding_mode !== 'at_post';
    return {
      title: 'Details are locked',
      message: `${who} applied on these terms, so they can't change now.${canRaise ? ' You can still raise the reward from the Reward line.' : ''} Review the applications, or cancel the bounty if you no longer need it.`,
    };
  }
  if (bounty.accepted_by || bounty.status === 'in_progress' || bounty.status === 'cancellation_requested') {
    return {
      title: "Can't edit this bounty",
      message: "A hunter has been hired, so the agreed details can't change. Message them, or use Report a problem if something's wrong.",
    };
  }
  return { title: "Can't edit this bounty", message: 'This bounty has ended, so its details are kept as they were.' };
}

function makeStyles(p: PosterPalette) {
  return StyleSheet.create({
    applicantError: { gap: 8 },
    hireBanner: { gap: 4 },
    centered: { flex: 1, backgroundColor: p.bg, justifyContent: 'center', gap: 12, padding: 24 },
    flex: { flex: 1 },
    personNav: { flexDirection: 'row', gap: 10 },    smallMuted: { color: p.ink2, fontSize: 15, lineHeight: 22 },
    h2: { color: p.ink, fontSize: 20, fontWeight: '800', paddingTop: 4 },
    details: { borderTopWidth: 1, borderBottomWidth: 1, borderColor: p.line },
    detailsToggle: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 56 },
    detailsLabel: { color: p.ink, fontSize: 17, fontWeight: '700' },
    detailsBody: { gap: 8, paddingBottom: 12 },
    detailsText: { color: p.ink, fontSize: 16, lineHeight: 24 },
    detailsMuted: { flex: 1, color: p.ink2, fontSize: 15, lineHeight: 22 },
    detailRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 8 },
  });
}
