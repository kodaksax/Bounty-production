import type { BountyDraft } from 'app/hooks/useBountyDraft';
import { useBountyDraft } from 'app/hooks/useBountyDraft';
import { PublishFundingGate } from 'app/screens/CreateBounty/PublishFundingGate';
import { PostCelebration } from 'app/screens/CreateBounty/quick/PostCelebration';
import { StepDirectionContext } from 'app/screens/CreateBounty/quick/QuickStepLayout';
import { StepPay } from 'app/screens/CreateBounty/quick/StepPay';
import { StepPhotos } from 'app/screens/CreateBounty/quick/StepPhotos';
import type { DetailTarget } from 'app/screens/CreateBounty/quick/StepPostPublish';
import { StepPostPublish } from 'app/screens/CreateBounty/quick/StepPostPublish';
import { StepTask } from 'app/screens/CreateBounty/quick/StepTask';
import { MIN_DETAIL_LENGTH } from 'app/screens/CreateBounty/quick/stepTaskCopy';
import { StepWhen } from 'app/screens/CreateBounty/quick/StepWhen';
import { StepWhere } from 'app/screens/CreateBounty/quick/StepWhere';
import { publishScheduleFromChip } from 'app/screens/CreateBounty/quick/whenChips';
import {
  COMPOSER_STEP_TITLES,
  composerScreenForStep,
  createComposerTelemetry,
} from 'app/screens/CreateBounty/composerTelemetry';
import { readPostedBounty, rebaseDetailDraft } from 'app/screens/CreateBounty/postedBounty';
import type { PostField } from 'app/screens/CreateBounty/postStepFields';
import {
  fieldForPatch,
  incompleteFieldsForStep,
  resumeStepForDraft,
} from 'app/screens/CreateBounty/postStepFields';
import { detailsSourceFor } from 'app/screens/CreateBounty/quick/taskDetails';
import { findTaskTemplateByTitle } from 'app/screens/CreateBounty/quick/taskTemplates';
import { ResumeDraftBanner } from 'app/screens/CreateBounty/ResumeDraftBanner';
import { useBountyPublish } from 'app/screens/CreateBounty/useBountyPublish';
import { bountyService } from 'app/services/bountyService';
import { ErrorBanner } from 'components/error-banner';
import { EmailVerificationBanner } from 'components/ui/email-verification-banner';
import { openEmailCodeSheet } from 'lib/services/email-code-gate';
import { useAuthContext } from 'hooks/use-auth-context';
import { useAcquisitionQuestion } from 'hooks/useAcquisitionQuestion';
import { useEmailVerification } from 'hooks/use-email-verification';
import { useBackHandler } from 'hooks/useBackHandler';
import type { ComposerEntryKind } from 'lib/analytics/composer-entry';
import { markPosterActivated } from 'lib/analytics/lifecycle';
import { authProfileService } from 'lib/services/auth-profile-service';
import { notifyBountyPublished } from 'lib/moments/publishSignal';
import { analyticsService } from 'lib/services/analytics-service';
import { invitePastHelper, trackRehireInviteSkipped } from 'lib/services/rehire-invite-service';
import { trackPostedConfirmationTapped, trackPostedConfirmationViewed } from 'lib/services/focus-analytics';
import { markDraftAbandoned } from 'lib/storage/abandoned-draft';
import { useStripe } from 'lib/stripe-context';
import { useAppThemeContext } from 'lib/themes/AppThemeContext';
import { validateContactInfo, validateDescription } from 'lib/utils/bounty-validation';
import { withoutPastSchedule } from 'lib/utils/schedule-utils';
import { getDraftCompleteness } from 'lib/utils/bounty-completeness';
import { describePublishError } from 'app/services/bountyPublishErrors';
import { describeBountyUpdateError } from 'lib/services/bounty-update-error';
import { SEARCH_FALLBACK_ENTRY_POINT } from 'lib/utils/search-post-fallback';
import { createForegroundTimer, getMonotonicNow } from 'lib/utils/foreground-timer';
import { useWallet } from 'lib/wallet-context';
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  AppState,
  Dimensions,
  Platform,
  View,
} from 'react-native';
import { ScreenLoader } from '../../../components/ui/screen-loader';
import { useAndroidKeyboardOverlap, useKeyboardInset } from '../../../components/ui/keyboard-avoiding';
import { useTabPager } from '../../../components/ui/tab-pager';
import { jobContextProps } from 'lib/analytics/job-context';

interface CreateBountyFlowProps {
  onComplete?: (bountyId: string) => void;
  onCancel?: () => void;
  onStepChange?: (step: number) => void;
  /**
   * Whether the host should keep this instance when the poster leaves it: true
   * while a publish is in flight and once the bounty is posted, so the
   * confirmation is still there when they come back.
   */
  onKeepOnLeaveChange?: (keep: boolean) => void;
  /** Done with the posted bounty: the host starts a fresh flow at step 1. */
  onRestart?: () => void;
  /** Where this flow was opened from — the `post_flow_started` funnel prop.
   * Defaults to 'unknown' rather than being required, since a couple of
   * older/test call sites don't pass it. */
  entryPoint?: string;
  /**
   * How the poster got here: `composer_opened.entry_kind`. Required so every
   * call site has to say (see lib/analytics/composer-entry.ts). Like
   * `entryPoint`, it is read when the flow opens, not at mount.
   */
  entryKind: ComposerEntryKind;
  /**
   * Attests that THIS mount was caused by an explicit "Post a bounty" tap
   * (a bottom-nav press, a segmented-control tab press, an empty-state CTA
   * — not a screen simply defaulting to showing the composer). Gates
   * `post_flow_started` — see the event's doc comment in
   * lib/services/analytics-service.ts for why this exists. Defaults to
   * false so an unaudited call site under-reports rather than silently
   * re-introducing the leak.
   */
  deliberateTap?: boolean;
  /**
   * Top gap the host wants above the flow. Applied to every screen except
   * step 1, whose green hero sits flush under the (green-tinted) status-bar
   * strip. Defaults to 0.
   */
  topInset?: number;
  /**
   * Whether the flow is the screen actually in front of the poster. A host
   * that preloads it off-screen (the tab shell keeps the Post tab mounted
   * beside Home and Profile so swiping in is instant) passes false until
   * the poster lands on it. While false the flow is inert: no funnel
   * analytics or timers, no Android back handler, no status-bar tint — so a
   * preloaded flow the poster never opens leaves no trace. Defaults to true.
   */
  isActive?: boolean;
}

/**
 * The flow publishes after the task, the location, and the amount. Location is
 * a required step because an in-person bounty needs coordinates to reach nearby
 * hunters (hunter_service_areas proximity notifications + the feed's radius
 * search) — without them the bounty is live but unmatchable. The remaining
 * details (photos, timing) stay optional and are offered afterwards, on
 * StepPostPublish, against the live bounty.
 */
const TOTAL_STEPS = 3;
const STEP_TITLES = COMPOSER_STEP_TITLES;

/**
 * Identifies this posting surface in the shared posting funnel. The onboarding
 * poster branch (app/onboarding/details.tsx) emits the same events with
 * `surface: 'onboarding'` so both can be analysed as one funnel.
 */
const POST_SURFACE = 'create_flow';

/**
 * The `variant` prop on the post-flow "graveyard" funnel events (see
 * analytics-service.ts). This surface gates publishing on task, location, and
 * amount, so it reports as `three_step`. The value changed from `two_step` when
 * the required Location step returned: step_index/step_name no longer mean the
 * same thing, so funnel comparisons against the old two-step numbers must
 * filter on this to stay honest.
 */
const POST_FLOW_VARIANT = 'three_step';

/**
 * A poster can leave the app open on a step for a very long time without
 * ever backgrounding it — cap the reported duration so one outlier session
 * doesn't skew the funnel's median/p75, while still flagging it via
 * `seconds_capped` so the dashboard can filter capped sessions out of timing
 * percentiles without dropping them from conversion rates.
 */
const SECONDS_CAP = 1800;

function capSeconds(rawSeconds: number): { seconds: number; capped: boolean } {
  if (rawSeconds > SECONDS_CAP) {
    return { seconds: SECONDS_CAP, capped: true };
  }
  return { seconds: rawSeconds, capped: false };
}

export function CreateBountyFlow({
  onComplete,
  onCancel,
  onStepChange,
  onKeepOnLeaveChange,
  onRestart,
  entryPoint = 'unknown',
  entryKind,
  deliberateTap = false,
  topInset = 0,
  isActive = true,
}: CreateBountyFlowProps) {
  const [currentStep, setCurrentStep] = useState(1);
  // 1 = advancing, -1 = going back. Read by each step's layout to pick the side
  // it slides in from.
  const [stepDirection, setStepDirection] = useState(1);
  // The step the "Continue your post" banner offers to jump to, or null while
  // it isn't showing. Set at most once per flow instance, when the poster
  // arrives with a saved draft that is already past step 1.
  const [resumePromptStep, setResumePromptStep] = useState<number | null>(null);
  // Search's "Post this" arrives with the title already filled from the
  // query, so step 1 opens on the details field (with the "when" chips) as
  // the flow opens. Cleared once StepTask has asked for the focus.
  const [focusDetailOnOpen, setFocusDetailOnOpen] = useState(false);
  // Set right before a resume jump so the step-view effect doesn't report it
  // as post_step_completed — the poster skipped those steps, not finished
  // them, in this visit.
  const resumeJumpRef = useRef(false);
  // How the next forward step change was triggered, for post_step_completed's
  // advance_trigger: 'template' when a template tap advanced step 1 on its
  // own (StepTask onTemplateAdvance), else the step's own Next/Continue.
  const advanceTriggerRef = useRef<'next' | 'template'>('next');

  // --- Post-publish phase -------------------------------------------------
  // Non-null once the bounty is live. From here on the flow is no longer
  // editing a draft: `postedDraft` is the published snapshot plus whatever
  // optional details have since been persisted onto the real row.
  const [postedBountyId, setPostedBountyId] = useState<string | null>(null);
  const [postedDraft, setPostedDraft] = useState<BountyDraft | null>(null);
  // Whether the reward was charged at publish, per the server's funding_mode.
  const [postedFunded, setPostedFunded] = useState(false);
  // The past helper who was told about this job (#1317), once the server says so.
  const [toldHelperName, setToldHelperName] = useState<string | null>(null);
  // Someone has applied, so the terms they applied on can no longer change.
  const [postedHasApplicants, setPostedHasApplicants] = useState(false);
  // The congratulations moment shown once, right after publishing, over the
  // confirmation step it then fades into.
  const [celebrating, setCelebrating] = useState(false);
  // The poster whose publish hasn't been announced to the moments queue yet.
  // Announcing it releases the prompts a first bounty was holding back, the
  // notification ask first; sent at publish, that sheet slid over the
  // celebration about a second in (golden-path experience audit 2026-12-11).
  // So it waits for the celebration to finish, or for the flow to unmount.
  const publishSignalPendingRef = useRef<string | null>(null);
  const releasePublishSignal = () => {
    const userId = publishSignalPendingRef.current;
    if (!userId) return;
    publishSignalPendingRef.current = null;
    notifyBountyPublished(userId);
  };
  const releasePublishSignalRef = useRef(releasePublishSignal);
  releasePublishSignalRef.current = releasePublishSignal;
  useEffect(() => () => releasePublishSignalRef.current(), []);
  // Which optional-detail screen is open over the confirmation screen, and the
  // working copy it edits. Kept separate from `postedDraft` so backing out of a
  // detail screen discards its edits instead of leaving the confirmation
  // screen showing something that was never saved.
  const [detailTarget, setDetailTarget] = useState<DetailTarget | null>(null);
  const [detailDraft, setDetailDraft] = useState<BountyDraft | null>(null);
  const [isSavingDetail, setIsSavingDetail] = useState(false);
  const [detailValidationError, setDetailValidationError] = useState<string | null>(null);
  // How far the flow's bottom edge sits above the screen's bottom edge. Both
  // hosts lift the flow clear of the BottomNav (+ safe area), and the keyboard
  // covers that strip too — so the keyboard padding must skip it, or the CTA
  // floats that far above the keyboard.
  const flowRootRef = useRef<View>(null);
  const [keyboardOffset, setKeyboardOffset] = useState(0);
  const measureKeyboardOffset = () => {
    flowRootRef.current?.measureInWindow((_x, y, _w, height) => {
      const below = Math.max(0, Math.round(Dimensions.get('window').height - (y + height)));
      setKeyboardOffset(prev => (prev === below ? prev : below));
    });
  };
  const { inset: iosKeyboardInset } = useKeyboardInset({ offset: keyboardOffset });
  // Android draws edge-to-edge and the window no longer shrinks for the
  // keyboard, so there the overlap is measured off this same root instead.
  // Without it every step's Next sat under the keyboard (Galaxy A23 replay,
  // 2026-10-14).
  const { inset: androidKeyboardInset, remeasure: remeasureAndroidKeyboard } =
    useAndroidKeyboardOverlap(flowRootRef);
  const keyboardInset = Platform.OS === 'android' ? androidKeyboardInset : iosKeyboardInset;
  // The authoritative copy of the in-progress detail edits. `detailDraft`
  // state drives rendering; this ref is what actually gets persisted. They
  // exist separately because the step screens patch and advance within a
  // single tick — StepWhere geocodes the typed address, calls onUpdate with
  // the coordinates, then immediately calls onNext — and `detailDraft` read
  // during that same tick is still the pre-patch value, so the last edit
  // before Continue (coordinates, a batch of uploaded photos) would never
  // reach the bounty row.
  const detailDraftRef = useRef<BountyDraft | null>(null);
  // Snapshot of the draft taken when publishing starts, since useBountyPublish
  // calls clearDraft() before it reports back — by the time onPublished runs,
  // `draft` itself has been reset to defaults.
  const publishedDraftRef = useRef<BountyDraft | null>(null);
  const { session } = useAuthContext();
  // Second chance at "How did you hear about Bounty?" for someone who gave no
  // answer in onboarding. Held here, not in StepPostPublish, which unmounts
  // while a detail screen is open. Waits for the celebration to finish, so it
  // only counts as shown once the confirmation can be seen.
  const acquisitionQuestion = useAcquisitionQuestion({
    surface: 'first_post',
    userId: session?.user?.id,
    enabled: !!postedBountyId && !celebrating && isActive,
  });
  const { draft, saveDraft, clearDraft, isLoading } = useBountyDraft(session?.user?.id);
  const { createEscrow, balance } = useWallet();
  const { paymentMethods } = useStripe();
  const { theme } = useAppThemeContext();
  const { isEmailVerified, canPostBounties, userEmail, needsEmailCode } = useEmailVerification();
  // In the tab shell's pager, step 1's status-bar tint slides with this
  // page, so it may be up while the flow is preloaded beside the current
  // tab (it is off-screen then). Anywhere else it must wait for isActive.
  const tabPager = useTabPager();
  const inTabPager = tabPager !== null;
  // Read by the unmount effect for post_step_abandoned's tab_change_source.
  const getTabChangeSourceRef = useRef(tabPager?.getTabChangeSource);
  getTabChangeSourceRef.current = tabPager?.getTabChangeSource;

  // Posting-funnel bookkeeping. These stay local to this orchestrator;
  // `publishedRef` (below) comes from useBountyPublish so post_abandoned
  // never double-counts a completed publish.
  //
  // TWO distinct "started" notions, deliberately not merged:
  //
  //  - `flowMountedRef` — the composer is in front of the poster
  //    (`isActive`) and its draft settled. This is a RENDER fact, not a
  //    user fact: it becomes true whenever the Post tab is landed on (see
  //    app/tabs/bounty-app.tsx), so it is also true for someone who merely
  //    tapped or swiped through the tab bar. A preloaded, never-shown flow
  //    never sets it. It gates the "graveyard" funnel's timers and
  //    post_step_abandoned, whose denominator is post_flow_started.
  //
  //  - `composerStartedRef` — the poster actually interacted with the
  //    composer. Gates post_started/post_abandoned. See
  //    markComposerStarted() below for why this exists.
  const flowMountedRef = useRef(false);
  const composerStartedRef = useRef(false);
  // Whether a saved draft was already present when the poster ARRIVED, not
  // whether one exists by the time they first interact. Snapshotted at
  // mount-settle because post_started now fires later than that, and by then
  // the poster's own first keystroke would make every start look "resumed".
  const resumedDraftRef = useRef(false);
  // Mirrors `currentStep` for use inside cleanup/callbacks that would
  // otherwise close over a stale value.
  const currentStepRef = useRef(1);

  // "Graveyard" funnel bookkeeping (post_flow_started/post_step_completed/
  // post_step_abandoned/bounty_published — see analytics-service.ts).
  // flowTimerRef/stepTimerRef accumulate FOREGROUND-ONLY elapsed time (see
  // lib/utils/foreground-timer.ts) so a backgrounded phone call or a poster
  // setting the app down doesn't inflate seconds_total/seconds_on_step.
  // flowTimerRef starts once, at post_flow_started; stepTimerRef resets on
  // every step transition.
  const flowTimerRef = useRef(createForegroundTimer());
  const stepTimerRef = useRef(createForegroundTimer());
  // Guards post_step_viewed against firing more than once for the same step
  // entry — see the post_step_viewed effect below.
  const lastViewedStepRef = useRef<number | null>(null);
  // Backgrounded time for the CURRENT step only, feeding post_step_abandoned's
  // background_seconds. Reset alongside stepTimerRef on every step
  // transition; backgroundedAtRef holds the in-progress segment while
  // currently backgrounded (folded in on the next resume, or read live if
  // still backgrounded when the flow unmounts).
  const stepBackgroundMsRef = useRef(0);
  const backgroundedAtRef = useRef<number | null>(null);
  const titleTypedFiredRef = useRef(false);
  // Held here because the step screens unmount on every step change, and
  // "first keystroke" / "once per field and rule" are per composer session.
  const telemetryRef = useRef(createComposerTelemetry());
  // Snapshots `deliberateTap` at construction — a ref initializer runs only
  // on this instance's first render, so a later prop change (or a parent
  // re-render that leaves this component mounted) can't retroactively flip
  // whether the mount that already fired post_flow_started counted as
  // deliberate.
  const deliberateTapRef = useRef(deliberateTap);
  // Same reasoning as deliberateTapRef, plus it keeps the unmount effect
  // below (deps: []) from closing over a stale prop.
  const entryPointRef = useRef(entryPoint);
  // The Post tab is preloaded, so this instance exists before anyone says why
  // the poster is coming. The entry point is only fixed once the flow opens.
  if (!flowMountedRef.current) entryPointRef.current = entryPoint;
  const entryKindRef = useRef(entryKind);
  if (!flowMountedRef.current) entryKindRef.current = entryKind;
  // Guards post_field_focused against firing more than once per flow
  // instance — the composer-engagement signal only cares about the FIRST
  // real interaction.
  const fieldFocusedFiredRef = useRef(false);
  // Field-level attribution for post_step_abandoned: the last field the
  // poster focused or edited, and every field they edited, in this flow
  // instance. Both stay empty for a mount nobody interacted with.
  const lastFieldRef = useRef<PostField | null>(null);
  const fieldsTouchedRef = useRef<Set<PostField>>(new Set());
  // The unmount cleanup below has no deps, so it reads the draft through
  // this ref to judge which required fields were still incomplete.
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const userIdRef = useRef(session?.user?.id);
  userIdRef.current = session?.user?.id;
  // Set right before an explicit exit path runs, so the post_step_abandoned
  // cleanup below can attribute *why* the flow was left. Left null when the
  // unmount is caused by something this component can't see directly (e.g.
  // the host screen switching bottom-nav tabs while this flow is still
  // mounted) — that residual case reads as 'tab'.
  const exitMethodRef = useRef<'back' | 'close' | 'tab' | 'background' | null>(null);
  // Tracks whether the app itself is foregrounded, independent of in-app
  // navigation, so an abandon that happens while backgrounded is attributed
  // to 'background' rather than whatever in-app exit path happens to run
  // after the fact.
  const appStateRef = useRef(AppState?.currentState ?? 'active');

  useEffect(() => {
    let subscription: { remove?: () => void } | null = null;
    try {
      if (AppState?.addEventListener) {
        subscription = AppState.addEventListener('change', next => {
          const wasActive = appStateRef.current === 'active';
          const nowActive = next === 'active';
          appStateRef.current = next;

          if (wasActive && !nowActive) {
            flowTimerRef.current.pause();
            stepTimerRef.current.pause();
            backgroundedAtRef.current = getMonotonicNow();
          } else if (!wasActive && nowActive) {
            flowTimerRef.current.resume();
            stepTimerRef.current.resume();
            if (backgroundedAtRef.current !== null) {
              stepBackgroundMsRef.current += getMonotonicNow() - backgroundedAtRef.current;
              backgroundedAtRef.current = null;
            }
          }
        });
      }
    } catch {
      // AppState may be unavailable in some test environments; skip gracefully.
    }
    return () => {
      try {
        subscription?.remove?.();
      } catch {
        // best-effort cleanup
      }
    };
  }, []);

  /** Jump to an arbitrary step (the review screen's Edit links, and the
   * insufficient-balance gate's "Edit amount"). */
  const handleGoToStep = (target: number) => {
    setStepDirection(target >= currentStep ? 1 : -1);
    setCurrentStep(target);
  };

  const {
    publish: handlePublish,
    retry,
    isSubmitting,
    submitError,
    resetSubmitError,
    publishedRef,
    funding,
    showInsufficientBalanceFromAmountStep,
  } = useBountyPublish({
    surface: POST_SURFACE,
    draft,
    clearDraft,
    balance,
    createEscrow,
    paymentMethods,
    sessionUserId: session?.user?.id,
    canPostBounties,
    // StepPostPublish IS the success confirmation, so the native
    // "Bounty Posted!" alert would be a redundant second one.
    suppressSuccessAlert: true,
    onPublished: (bountyId, meta) => {
      const { seconds: secondsTotal, capped: secondsCapped } = capSeconds(
        flowTimerRef.current.elapsedSeconds()
      );
      // The single canonical terminal event for a live bounty. Merges the
      // business payload from useBountyPublish's `meta` with this flow's own
      // timing/variant props. (Historically post_published fired here too —
      // that duplicate was removed 2026-08-28.)
      analyticsService.trackEvent('bounty_published', {
        role: 'poster',
        surface: meta.surface,
        composer_screen: composerScreenForStep(TOTAL_STEPS),
        bounty_id: bountyId,
        // Always 'new': this create flow is the only bounty_published site,
        // every call mints a fresh bounty id, and the app has no relist or
        // boost path ("repost" opens this same empty composer). No bounty_id
        // was published twice in the 30 days to 2026-09-28. A future relist or
        // boost path must send 'republish' / 'boost'.
        publish_type: 'new',
        amount: meta.amountDollars,
        amount_cents: meta.amountCents,
        is_for_honor: meta.isForHonor,
        funded: meta.funded,
        category: meta.category,
        work_type: meta.workType,
        architecture: meta.architecture,
        queued_offline: meta.queuedOffline,
        // No category-chip UI exists yet on this arm — always false.
        used_chip: false,
        // The step-1 details as published: typed, or a template example the
        // poster edited ('template_example' can't pass step 1).
        details_source: publishedDraftRef.current ? detailsSourceFor(publishedDraftRef.current) : null,
        // What kind of job, from its words, and how complete the listing is.
        // The stored category is empty for most jobs (no picker; #1147).
        ...(publishedDraftRef.current ? jobContextProps(publishedDraftRef.current) : {}),
        seconds_total: secondsTotal,
        seconds_capped: secondsCapped,
        variant: POST_FLOW_VARIANT,
      });
      // First successful publish by this user (once per device) — see
      // lib/analytics/lifecycle.ts.
      void markPosterActivated(session?.user?.id, {
        bounty_id: bountyId,
        amount: meta.amountDollars,
        surface: meta.surface,
        composer_screen: composerScreenForStep(TOTAL_STEPS),
      });
      // Releases the moments a poster's first bounty was holding back, and
      // lets the notification ask follow (lib/moments/publishSignal.ts) — once
      // the celebration below has finished, not over it.
      publishSignalPendingRef.current = session?.user?.id ?? null;
      // Hand off to the confirmation screen rather than leaving the flow —
      // onComplete now fires from its Continue button, so the host screen
      // still navigates to the feed, just one screen later.
      setPostedBountyId(bountyId);
      setPostedDraft(publishedDraftRef.current ?? draft);
      setPostedFunded(meta.funded);
      setCelebrating(true);
      // Reposting a finished job: tell the helper who did it last time, unless
      // the poster turned that off. The job is live either way.
      const { pastHelper, tellPastHelper } = publishedDraftRef.current ?? draft;
      if (pastHelper && tellPastHelper === false) {
        trackRehireInviteSkipped(bountyId, 'turned_off');
      } else if (pastHelper) {
        void invitePastHelper(bountyId, pastHelper.id).then(result => {
          if (result === 'sent') setToldHelperName(pastHelper.name);
        });
      }
    },
    // Compensation is the last pre-publish step. This was hard-coded to 2
    // from the two-step flow, so once Location became step 2 "Edit amount"
    // dropped the poster on the address screen instead of the price.
    onEditAmount: () => handleGoToStep(TOTAL_STEPS),
    onCancelGate: onCancel,
  });

  // The confirmation is on screen: the celebration is over and nothing covers
  // it. Once per bounty; coming back to it later isn't a second view.
  const confirmationShownAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (!postedBountyId || celebrating || !isActive || confirmationShownAtRef.current !== null) return;
    confirmationShownAtRef.current = Date.now();
    trackPostedConfirmationViewed({
      bountyId: postedBountyId,
      funded: postedFunded,
      isComplete: !postedDraft || getDraftCompleteness(postedDraft).isComplete,
    });
  }, [postedBountyId, celebrating, isActive, postedFunded, postedDraft]);
  const trackConfirmationTap = (action: 'manage' | 'see_applicants' | 'add_detail' | 'post_another') => {
    if (!postedBountyId) return;
    const shownAt = confirmationShownAtRef.current;
    trackPostedConfirmationTapped({
      bountyId: postedBountyId,
      action,
      secondsSinceViewed: shownAt === null ? null : Math.round((Date.now() - shownAt) / 1000),
    });
  };

  const keepOnLeave = isSubmitting || !!postedBountyId;
  useEffect(() => {
    onKeepOnLeaveChange?.(keepOnLeave);
  }, [keepOnLeave, onKeepOnLeaveChange]);

  // Leaving mid-celebration ends it, so it isn't replayed on return and the
  // moments it was holding back are let go.
  useEffect(() => {
    if (isActive || !celebrating) return;
    setCelebrating(false);
    releasePublishSignalRef.current();
  }, [isActive, celebrating]);

  // Back on the confirmation, from another tab or the bounty's own page: catch
  // up with whatever happened to the bounty meanwhile.
  const syncPostedBounty = async (isStale: () => boolean) => {
    if (!postedBountyId || !postedDraft) return;
    const read = await readPostedBounty(postedBountyId, postedDraft);
    // A save that started or landed meanwhile is newer than this read.
    if (isStale() || isSavingDetailRef.current || postedDraftRef.current !== postedDraft) return;
    if (read.state === 'unknown') return;
    if (read.state === 'closed') {
      onRestart?.();
      return;
    }
    setPostedHasApplicants(read.hasApplicants);
    setPostedDraft({ ...postedDraft, ...read.live });
    if (read.hasApplicants) {
      handleCancelDetail();
    } else if (detailDraftRef.current) {
      const rebased = rebaseDetailDraft(detailDraftRef.current, postedDraft, read.live);
      detailDraftRef.current = rebased;
      setDetailDraft(rebased);
    }
  };
  const syncPostedBountyRef = useRef(syncPostedBounty);
  syncPostedBountyRef.current = syncPostedBounty;
  const postedDraftRef = useRef(postedDraft);
  postedDraftRef.current = postedDraft;
  const isSavingDetailRef = useRef(isSavingDetail);
  isSavingDetailRef.current = isSavingDetail;
  const wasActiveRef = useRef(isActive);
  useEffect(() => {
    const returned = isActive && !wasActiveRef.current;
    wasActiveRef.current = isActive;
    if (!returned) return;
    let stale = false;
    void syncPostedBountyRef.current(() => stale);
    return () => {
      stale = true;
    };
  }, [isActive]);

  const handleNext = () => {
    // Advancing a step is composer intent even if the title arrived from a
    // resumed draft and the poster never focused the field.
    markComposerStarted('step_advance');
    setResumePromptStep(null);
    // post_title_typed — fires once, the first time the poster advances past
    // the title step (step 1), regardless of how many times they later
    // return to it.
    if (currentStep === 1 && !titleTypedFiredRef.current) {
      titleTypedFiredRef.current = true;
      analyticsService.trackEvent('post_title_typed', {
        surface: POST_SURFACE,
        composer_screen: composerScreenForStep(1),
        // No category-chip UI exists yet on the control arm — always false.
        used_chip: false,
        char_count: (draft.title || '').trim().length,
        variant: POST_FLOW_VARIANT,
        deliberate_entry: deliberateTapRef.current,
      });
    }
    if (currentStep < TOTAL_STEPS) {
      const next = currentStep + 1;
      setStepDirection(1);
      setCurrentStep(next);
    }
  };

  const handleBack = () => {
    if (currentStep > 1) {
      const prev = currentStep - 1;
      setStepDirection(-1);
      setCurrentStep(prev);
    }
  };

  /** A template tap filled in step 1 (StepTask has already checked it): on to step 2. */
  const handleTemplateAdvance = () => {
    if (currentStep !== 1) return;
    advanceTriggerRef.current = 'template';
    handleNext();
  };

  /** Step 2's "Edit" on the task summary: back to step 1, on the details. */
  const handleEditTask = () => {
    setFocusDetailOnOpen(true);
    handleBack();
  };

  /** Step 2's CTA. Snapshots the draft first — publishing clears it. */
  const handlePublishFromAmountStep = (payment: Pick<BountyDraft, 'amount' | 'isForHonor'>) => {
    // Backstop so a publish can never outrun its own funnel start — every
    // realistic path here already went through handleNext.
    markComposerStarted('publish');
    // A step-1 "when" chip becomes the schedule it stands for, so the bounty
    // isn't published as "Limited details" for a question the poster answered.
    // The composer stays mounted between visits, so a time picked days ago can
    // have gone by without the draft being loaded again (#1350).
    const currentDraft = withoutPastSchedule(draft);
    const publishDraft = { ...currentDraft, ...payment, ...publishScheduleFromChip(currentDraft) };
    publishedDraftRef.current = publishDraft;
    // A new email account confirms its address with a code first; the post
    // goes out as soon as the code is accepted (lib/services/email-code-gate).
    if (needsEmailCode) {
      openEmailCodeSheet(() => handlePublish(publishDraft));
      return;
    }
    // handlePublish is synchronous: deferred-funding eligibility is prefetched
    // when the amount is chosen, precisely so the tap does not wait on a
    // round-trip before showing either the funding gate or the submit spinner.
    // Failures inside the submit it kicks off are surfaced by useBountyPublish's
    // onError / ErrorBanner.
    handlePublish(publishDraft);
  };

  /** Open one of the optional-detail screens over the confirmation screen. */
  const handleAddDetail = (target: DetailTarget) => {
    if (!postedDraft) return;
    trackConfirmationTap('add_detail');
    detailDraftRef.current = postedDraft;
    setDetailDraft(postedDraft);
    setDetailValidationError(null);
    setDetailTarget(target);
    setStepDirection(1);
  };

  /**
   * Apply one step screen's edit to the working copy. Patches compose off the
   * ref rather than off React state so several updates dispatched in the same
   * tick (the upload hook fires onUploaded once per photo in a synchronous
   * loop) all survive instead of the last one clobbering the rest.
   */
  const applyDetailPatch = (patch: Partial<BountyDraft>) => {
    const base = detailDraftRef.current;
    if (!base) return;
    const next = { ...base, ...patch };
    detailDraftRef.current = next;
    setDetailValidationError(null);
    setDetailDraft(next);
  };

  /** Back out of a detail screen, discarding its unsaved edits. */
  const handleCancelDetail = () => {
    detailDraftRef.current = null;
    setDetailValidationError(null);
    setDetailTarget(null);
    setDetailDraft(null);
    setStepDirection(-1);
  };

  /**
   * Persist a detail screen's edits onto the LIVE bounty. On failure the
   * working copy is kept and the screen stays open so the poster can retry —
   * nothing here can leave the bounty itself in a bad state, since the row
   * already exists and only optional columns are being written.
   */
  const handleSaveDetail = async () => {
    // Read the ref, not `detailDraft` — see detailDraftRef's note above: a
    // screen that patches and advances in one tick has not re-rendered yet.
    const pendingDraft = detailDraftRef.current;
    if (!postedBountyId || !pendingDraft || isSavingDetail) return;

    if (detailTarget === 'photos') {
      const contactError = validateContactInfo(pendingDraft.description);
      if (contactError) {
        setDetailValidationError(contactError);
        return;
      }
      // Step 1 required these details (SBA-03); don't let this screen strip
      // them from the live bounty. Older bounties without them stay editable.
      if (!validateDescription(postedDraft?.description) && validateDescription(pendingDraft.description)) {
        setDetailValidationError(`Keep at least ${MIN_DETAIL_LENGTH} characters about what needs doing, and when.`);
        return;
      }
    }

    setIsSavingDetail(true);
    try {
      await bountyService.updateBountyDetails(postedBountyId, pendingDraft);
      setPostedDraft(pendingDraft);
      detailDraftRef.current = null;
      setDetailValidationError(null);
      setDetailTarget(null);
      setDetailDraft(null);
      setStepDirection(-1);
    } catch (error) {
      // describeBountyUpdateError keeps the plain reason the update threw
      // (BountyUpdateError) and turns anything raw into a sentence.
      // Alert is shimmed on web (stubs/react-native-web-alert.web.js), so no
      // platform guard — the old one made a failed save silent there.
      Alert.alert("Couldn't save", `${describeBountyUpdateError(error)}\n\nYour bounty is still posted.`, [
        { text: 'OK' },
      ]);
    } finally {
      setIsSavingDetail(false);
    }
  };

  /** Confirmation screen's CTA — leaves the flow for the bounty's own page. */
  const handleFinish = () => {
    if (postedBountyId && onComplete) {
      onComplete(postedBountyId);
      return true;
    }
    if (onCancel) {
      onCancel();
      return true;
    }
    return false;
  };

  /** "Continue your post" — jump straight to the first unfinished step. */
  const handleResumeContinue = () => {
    const target = resumePromptStep;
    if (target === null) return;
    markComposerStarted('resume');
    analyticsService.trackEvent('post_resume_prompt', {
      surface: POST_SURFACE,
      action: 'continued',
      composer_screen: composerScreenForStep(1),
      to_step: target,
      to_step_name: STEP_TITLES[target - 1],
      variant: POST_FLOW_VARIANT,
    });
    setResumePromptStep(null);
    resumeJumpRef.current = true;
    handleGoToStep(target);
  };

  const handleResumeDismiss = () => {
    if (resumePromptStep === null) return;
    analyticsService.trackEvent('post_resume_prompt', {
      surface: POST_SURFACE,
      action: 'dismissed',
      composer_screen: composerScreenForStep(1),
      to_step: resumePromptStep,
      to_step_name: STEP_TITLES[resumePromptStep - 1],
      variant: POST_FLOW_VARIANT,
    });
    setResumePromptStep(null);
  };

  /**
   * Leave the composer. There is no confirmation: every edit is autosaved to
   * the draft, so leaving loses nothing and the next visit resumes it. The old
   * dialog asked "Discard Draft?" and then said the progress would be saved —
   * an interruption whose two halves contradicted each other.
   */
  const handleCancel = () => {
    onCancel?.();
  };

  useBackHandler(() => {
    // Once published there is nothing to discard and no step to return to —
    // back closes an open detail screen, or leaves for the bounty's page.
    if (postedBountyId) {
      if (detailTarget) {
        handleCancelDetail();
        return true;
      } else {
        return handleFinish();
      }
    }
    if (currentStep > 1) {
      handleBack();
      return true;
    }
    // Android hardware back at step 1 is the only exit path this component
    // can directly attribute — tag it before handleCancel unmounts the flow
    // so the eventual post_step_abandoned reflects it.
    exitMethodRef.current = 'back';
    handleCancel();
    return true;
  }, isActive);

  useEffect(() => {
    onStepChange?.(currentStep);
  }, [currentStep, onStepChange]);

  // Flow mount — starts the graveyard funnel's timers and, for a mount a
  // call site attests was a deliberate "Post a bounty" tap, emits
  // post_flow_started. Runs once the draft load settles AND the flow is
  // active, so a preloaded flow starts its funnel when the poster arrives.
  //
  // This effect deliberately does NOT emit post_started; see
  // markComposerStarted() below.
  useEffect(() => {
    if (isLoading || !isActive || flowMountedRef.current) return;
    flowMountedRef.current = true;
    resumedDraftRef.current = Boolean(draft.title?.trim());
    flowTimerRef.current.start();
    stepTimerRef.current.start();
    stepBackgroundMsRef.current = 0;
    backgroundedAtRef.current = appStateRef.current === 'active' ? null : getMonotonicNow();
    if (entryPoint === SEARCH_FALLBACK_ENTRY_POINT && currentStepRef.current === 1) setFocusDetailOnOpen(true);
    if (deliberateTapRef.current) {
      analyticsService.trackEvent('composer_opened', {
        // Always 'poster': it names the composer's side of the marketplace,
        // not the person. Saved insights filter on it, so it stays. The
        // person's own role is `user_role`.
        role: 'poster',
        user_role: authProfileService.getPrimaryRoleForAnalytics() ?? 'none',
        composer_screen: composerScreenForStep(currentStepRef.current),
        variant: POST_FLOW_VARIANT,
        entry_point: entryPoint,
        entry_kind: entryKindRef.current,
        deliberate_entry: true,
      });
    }
    // Leaving the Post tab resets the flow to step 1, so a poster coming back
    // to a draft that had got further sees only a pre-filled title. Offer to
    // pick up where it stopped. A draft still unfinished on step 1 needs no
    // prompt — the poster is already looking at it.
    if (resumedDraftRef.current && currentStepRef.current === 1) {
      const resumeStep = resumeStepForDraft(draft);
      if (resumeStep > 1) {
        setResumePromptStep(resumeStep);
        analyticsService.trackEvent('post_resume_prompt', {
          surface: POST_SURFACE,
          action: 'shown',
          composer_screen: composerScreenForStep(1),
          to_step: resumeStep,
          to_step_name: STEP_TITLES[resumeStep - 1],
          variant: POST_FLOW_VARIANT,
          entry_point: entryPoint,
        });
      }
    }
    // `draft` is read only for the one-time snapshot above; listing it would
    // only re-run an effect that has already latched.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, isActive, draft.title, entryPoint]);

  /**
   * post_started — emitted at most once per composer instance, on the FIRST
   * genuine interaction with the composer.
   *
   * It used to fire from the mount effect above. That was wrong, and
   * measurably so: the host screen mounts this component whenever the Post
   * tab is selected and unmounts it when the poster leaves, so every pass
   * through the tab bar produced a post_started + post_abandoned pair. In
   * production that made the median gap between the two 0.9 seconds, put
   * 100% of post_step_abandoned into `exit_method: 'tab'`, and let single
   * sessions rack up 29 and 35 "composer opens" without a keystroke. The
   * `deliberateTap` gate added for post_flow_started doesn't help here —
   * a bottom-nav tab press IS a deliberate tap, it just isn't intent to
   * compose.
   *
   * So `post_started` now means: the poster typed, focused the title field,
   * advanced a step, tapped "Continue your post", or tried to publish.
   * Mount, focus, re-render, back navigation and app resume cannot reach it
   * — none of them call this.
   *
   * `trigger` records which of those it was, so the intent boundary itself
   * stays auditable rather than becoming another unexaminable default.
   */
  const markComposerStarted = (
    trigger: 'field_focus' | 'draft_edit' | 'step_advance' | 'resume' | 'publish'
  ) => {
    if (composerStartedRef.current) return;
    composerStartedRef.current = true;
    analyticsService.trackEvent('bounty_started', {
      role: 'poster',
      surface: POST_SURFACE,
      // snake_case is the single canonical spelling — it matches the
      // onboarding surface's emit so the two don't fragment the breakdown.
      resumed_draft: resumedDraftRef.current,
      entry_point: entryPointRef.current,
      deliberate_entry: deliberateTapRef.current,
      trigger,
      composer_screen: composerScreenForStep(currentStepRef.current),
    });
  };

  /** Draft edits are composer intent — wrap saveDraft rather than passing it
   * to the step screens raw. Only real onUpdate calls reach this; nothing
   * writes the draft on mount. */
  const handleDraftUpdate = (patch: Partial<BountyDraft>) => {
    markComposerStarted('draft_edit');
    // Editing step 1 answers the resume prompt — the poster chose to work
    // here. Its jump target could also be stale after the edit.
    setResumePromptStep(null);
    const field = fieldForPatch(patch);
    if (field) {
      lastFieldRef.current = field;
      fieldsTouchedRef.current.add(field);
    }
    saveDraft(patch);
  };

  /** post_field_focused — the composer-engagement signal, fired once per
   * flow instance on the first real interaction with the title field (the
   * flow's first screen), regardless of `deliberateTap`. `deliberate_entry`
   * lets this be segmented the same way as the rest of the funnel below —
   * see the `deliberate_entry` note above `bounty_published`. */
  const handleFieldFocused = (field?: 'title' | 'description' | 'template') => {
    // The earliest reliable intent signal in this UX: the title field is not
    // autoFocused, so reaching here always took a tap.
    markComposerStarted('field_focus');
    // The banner sits at the foot of step 1, where the keyboard is about to
    // come up — focusing a field means the poster is working here instead.
    setResumePromptStep(null);
    // Only a field name counts — a caller wired straight to onFocus passes
    // the focus event instead.
    const focusedField = typeof field === 'string' ? field : undefined;
    if (focusedField) lastFieldRef.current = focusedField;
    if (fieldFocusedFiredRef.current) return;
    fieldFocusedFiredRef.current = true;
    analyticsService.trackEvent('post_field_focused', {
      surface: POST_SURFACE,
      step_index: 1,
      composer_screen: composerScreenForStep(1),
      field: focusedField,
      variant: POST_FLOW_VARIANT,
      entry_point: entryPoint,
      deliberate_entry: deliberateTapRef.current,
    });
  };

  // post_step_viewed — per-step drop-off. Emitted exactly ONCE per step
  // entry, including backwards navigation (`direction` disambiguates).
  // lastViewedStepRef is what makes it once-per-entry: this effect also
  // re-runs whenever `isLoading` flips (draft autosaves do that on every
  // keystroke), which previously re-emitted the same step view dozens of
  // times per person. Also fires post_step_completed when the change is a
  // genuine forward advance, timing how long the poster spent on the step
  // they just left.
  useEffect(() => {
    // A preloaded flow's step 1 is first "viewed" when it becomes active.
    if (isLoading || !isActive) return;
    if (lastViewedStepRef.current === currentStep) return;

    const previousStep = currentStepRef.current;
    const isFirstEntry = lastViewedStepRef.current === null;
    lastViewedStepRef.current = currentStep;
    currentStepRef.current = currentStep;

    analyticsService.trackEvent('post_step_viewed', {
      surface: POST_SURFACE,
      direction: currentStep >= previousStep ? 'forward' : 'back',
      composer_screen: composerScreenForStep(currentStep),
      step_index: currentStep,
      step_name: STEP_TITLES[currentStep - 1],
      variant: POST_FLOW_VARIANT,
      deliberate_entry: deliberateTapRef.current,
    });

    const resumeJump = resumeJumpRef.current;
    resumeJumpRef.current = false;
    if (!isFirstEntry && currentStep > previousStep && !resumeJump) {
      const { seconds, capped } = capSeconds(stepTimerRef.current.elapsedSeconds());
      const detailsSource = detailsSourceFor(draftRef.current);
      analyticsService.trackEvent('post_step_completed', {
        step_index: previousStep,
        composer_screen: composerScreenForStep(previousStep),
        step_name: STEP_TITLES[previousStep - 1],
        seconds_on_step: seconds,
        seconds_capped: capped,
        details_source: detailsSource,
        // Task step only: a template wrote its example in and the poster
        // changed it. False for typed details. advance_trigger separates a
        // template tap that advanced on its own from a Next tap; template_id
        // is the template the title came from (null for a typed title).
        ...(previousStep === 1
          ? {
              example_edited: detailsSource === 'template_edited',
              advance_trigger: advanceTriggerRef.current,
              template_id: findTaskTemplateByTitle(draftRef.current.title)?.id ?? null,
            }
          : {}),
        variant: POST_FLOW_VARIANT,
        deliberate_entry: deliberateTapRef.current,
      });
    }

    advanceTriggerRef.current = 'next';

    // New step — restart per-step accumulation, including any in-progress
    // background segment (only time backgrounded *on this step* counts).
    stepTimerRef.current.reset();
    stepBackgroundMsRef.current = 0;
    if (backgroundedAtRef.current !== null) {
      backgroundedAtRef.current = getMonotonicNow();
    }
  }, [currentStep, isLoading, isActive]);

  // post_abandoned / post_step_abandoned — fire when the flow unmounts
  // without a publish. Covers both explicit cancel and navigating away,
  // which the cancel handler alone would miss.
  //
  // The two are gated DIFFERENTLY on purpose:
  //  - post_abandoned needs a genuine composer start, so it stays the exact
  //    mirror of post_started. No start, no abandon.
  //  - post_step_abandoned keeps firing for any mounted flow, because its
  //    funnel counterpart (post_flow_started) also counts mounts. Dropping
  //    it here would leave that funnel with starts and no terminations. It
  //    instead carries `composer_started` so incidental tab teardowns can be
  //    filtered out at query time rather than deleted at source.
  useEffect(() => {
    return () => {
      if (!flowMountedRef.current || publishedRef.current) return;
      // Backgrounding is the strongest available signal — if the app isn't
      // foregrounded right now, prefer that over an in-app exit path that
      // may just be the host screen tearing this component down as a side
      // effect of the same background/resume cycle. Otherwise fall back to
      // whatever explicit exit path set exitMethodRef, or 'tab' as the
      // residual bucket (e.g. the host screen switching bottom-nav tabs,
      // which unmounts this component directly without going through
      // handleCancel at all).
      const exitMethod: 'back' | 'close' | 'tab' | 'background' =
        appStateRef.current !== 'active' ? 'background' : (exitMethodRef.current ?? 'tab');
      // 'none' unless the exit was a tab change; 'unknown' outside the tab shell.
      const tabChangeSource =
        exitMethod === 'tab' ? (getTabChangeSourceRef.current?.() ?? 'unknown') : 'none';
      const { seconds, capped } = capSeconds(stepTimerRef.current.elapsedSeconds());
      // Fold in the still-open background segment when the flow is torn down
      // while backgrounded — the common case for exit_method: 'background'.
      const backgroundMs =
        stepBackgroundMsRef.current +
        (backgroundedAtRef.current === null ? 0 : getMonotonicNow() - backgroundedAtRef.current);
      const stepName = STEP_TITLES[currentStepRef.current - 1];
      analyticsService.trackEvent('post_step_abandoned', {
        step_index: currentStepRef.current,
        step_name: stepName,
        seconds_on_step: seconds,
        seconds_capped: capped,
        background_seconds: Math.round(backgroundMs / 1000),
        composer_screen: composerScreenForStep(currentStepRef.current),
        exit_method: exitMethod,
        tab_change_source: tabChangeSource,
        variant: POST_FLOW_VARIANT,
        deliberate_entry: deliberateTapRef.current,
        composer_started: composerStartedRef.current,
        // Which field the exit happened on (see postStepFields.ts). 'none'
        // rather than null so "never touched a field" is a breakdown value.
        last_field: lastFieldRef.current ?? 'none',
        fields_touched: Array.from(fieldsTouchedRef.current),
        incomplete_fields: incompleteFieldsForStep(stepName, draftRef.current),
      });

      // A poster who switched tabs away from an unfinished draft is who the
      // app-open resume prompt is for (app/hooks/useResumeComposerPrompt.ts).
      if (exitMethod === 'tab' && userIdRef.current && draftRef.current.title?.trim()) {
        void markDraftAbandoned(userIdRef.current);
      }

      // Only a composition that actually began can be abandoned.
      if (!composerStartedRef.current) return;
      analyticsService.trackEvent('post_abandoned', {
        surface: POST_SURFACE,
        step: currentStepRef.current,
        composer_screen: composerScreenForStep(currentStepRef.current),
        stepTitle: STEP_TITLES[currentStepRef.current - 1],
        // Carried here too so `exit_method: 'tab'` finally means "left a
        // real composition via the tab bar" on at least one event, rather
        // than only ever appearing on mounts nobody engaged with.
        exit_method: exitMethod,
        tab_change_source: tabChangeSource,
        entry_point: entryPointRef.current,
        deliberate_entry: deliberateTapRef.current,
      });
    };
  }, []);

  if (isLoading) {
    return <ScreenLoader label="Loading draft..." />;
  }

  if (funding.showTopUp || funding.showInsufficientBalance) {
    return (
      <View style={{ flex: 1, paddingTop: topInset }}>
        <PublishFundingGate funding={funding} />
      </View>
    );
  }

  return (
    // The container gives up only the part of the keyboard that overlaps the
    // flow itself: the step's scroll body shrinks and its pinned CTA sits just
    // above the keyboard. The strip under the flow (BottomNav + safe area) is
    // already covered by the keyboard, so it is excluded via keyboardOffset.
    // (KeyboardAvoidingScreen's `offset` isn't used here — it keeps that
    // offset as padding at rest, which suits safe-area-inset containers, not
    // this one.)
    <View
      ref={flowRootRef}
      testID="create-bounty-flow-root"
      onLayout={() => {
        measureKeyboardOffset();
        remeasureAndroidKeyboard();
      }}
      style={{ flex: 1 }}
    >
    <Animated.View
      style={{ flex: 1, backgroundColor: theme.background, paddingBottom: keyboardInset }}
    >
      <View
        className="flex-1"
        // Step 1's green hero runs under the status bar and pads itself; every
        // other screen — and step 1 with the email banner above the hero —
        // keeps the host's top gap.
        style={{
          paddingTop: !postedBountyId && currentStep === 1 && isEmailVerified ? 0 : topInset,
        }}
      >
        {!isEmailVerified && <EmailVerificationBanner email={userEmail} needsEmailCode={needsEmailCode} />}

        <StepDirectionContext.Provider value={stepDirection}>
          <View className="flex-1">
            {/* --- Pre-publish: the three steps that gate posting --- */}
            {!postedBountyId && currentStep === 1 && (
              <StepTask
                draft={draft}
                onUpdate={handleDraftUpdate}
                onNext={handleNext}
                onTemplateAdvance={handleTemplateAdvance}
                onFieldFocus={handleFieldFocused}
                telemetry={isActive ? telemetryRef.current : undefined}
                focusDetailOnOpen={focusDetailOnOpen && isActive}
                onFocusDetailOnOpenDone={() => setFocusDetailOnOpen(false)}
                // Off-screen outside the pager, its light status-bar icons
                // would apply over whichever screen is actually showing.
                tintStatusBar={isEmailVerified && (isActive || inTabPager)}
                topInset={isEmailVerified ? topInset : 0}
                onClose={
                  onCancel
                    ? () => {
                        exitMethodRef.current = 'close';
                        handleCancel();
                      }
                    : undefined
                }
                step={1}
                totalSteps={TOTAL_STEPS}
              />
            )}
            {/* Location is required here: StepWhere forward-geocodes a typed
                address before advancing, so an in-person bounty carries
                coordinates by the time it publishes. */}
            {!postedBountyId && currentStep === 2 && (
              <StepWhere
                draft={draft}
                telemetry={isActive ? telemetryRef.current : undefined}
                onUpdate={handleDraftUpdate}
                onNext={handleNext}
                onBack={handleBack}
                onEditTask={handleEditTask}
                step={2}
                totalSteps={TOTAL_STEPS}
              />
            )}
            {!postedBountyId && currentStep === 3 && (
              <StepPay
                draft={draft}
                telemetry={isActive ? telemetryRef.current : undefined}
                onUpdate={handleDraftUpdate}
                onNext={handlePublishFromAmountStep}
                onBack={handleBack}
                step={3}
                totalSteps={TOTAL_STEPS}
                onInsufficientBalance={showInsufficientBalanceFromAmountStep}
                ctaLabel="Post Bounty"
                isSubmitting={isSubmitting}
              />
            )}

            {/* --- Post-publish: confirmation, plus the optional detail
                screens it opens. These edit `detailDraft` (a working copy) and
                persist onto the live bounty via handleSaveDetail, NOT the
                draft — the draft was cleared at publish. --- */}
            {/* StepPostPublish renders underneath from the start, so the
                celebration's fade-out reveals it rather than cutting to it. */}
            {postedBountyId && postedDraft && !detailTarget && (
              <StepPostPublish
                draft={postedDraft}
                onAddDetail={handleAddDetail}
                onManage={() => {
                  trackConfirmationTap(postedHasApplicants ? 'see_applicants' : 'manage');
                  handleFinish();
                }}
                onPostAnother={
                  onRestart
                    ? () => {
                        trackConfirmationTap('post_another');
                        onRestart();
                      }
                    : undefined
                }
                hasApplicants={postedHasApplicants}
                funded={postedFunded}
                toldHelperName={toldHelperName}
                acquisitionQuestion={acquisitionQuestion}
                step={TOTAL_STEPS}
                totalSteps={TOTAL_STEPS}
              />
            )}
            {postedBountyId && detailDraft && detailTarget === 'photos' && (
              <StepPhotos
                draft={detailDraft}
                onUpdate={applyDetailPatch}
                onNext={handleSaveDetail}
                onBack={handleCancelDetail}
                detailsError={detailValidationError}
                isSaving={isSavingDetail}
                step={TOTAL_STEPS}
                totalSteps={TOTAL_STEPS}
              />
            )}
            {postedBountyId && detailDraft && detailTarget === 'where' && (
              <StepWhere
                draft={detailDraft}
                onUpdate={applyDetailPatch}
                onNext={handleSaveDetail}
                onBack={handleCancelDetail}
                isSaving={isSavingDetail}
                step={TOTAL_STEPS}
                totalSteps={TOTAL_STEPS}
              />
            )}
            {postedBountyId && detailDraft && detailTarget === 'when' && (
              <StepWhen
                draft={detailDraft}
                onUpdate={applyDetailPatch}
                onNext={handleSaveDetail}
                onBack={handleCancelDetail}
                isSaving={isSavingDetail}
                step={TOTAL_STEPS}
                totalSteps={TOTAL_STEPS}
              />
            )}
          </View>
        </StepDirectionContext.Provider>

        {/* Below the step rather than over it, so it never covers step 1's
            card or fights the keyboard (focusing a field hides it). */}
        {!postedBountyId && currentStep === 1 && resumePromptStep !== null && (
          <ResumeDraftBanner
            draftTitle={draft.title}
            nextStepName={STEP_TITLES[resumePromptStep - 1]}
            onContinue={handleResumeContinue}
            onDismiss={handleResumeDismiss}
          />
        )}

        {/* Web only: native shows the failure as a dialog (useBountyPublish
            onError), and showing both put it up twice. */}
        {submitError && Platform.OS === 'web' && (
          <View className="px-4 pb-4">
            <ErrorBanner
              error={describePublishError(submitError)}
              onDismiss={resetSubmitError}
              onAction={submitError ? () => retry(draft) : undefined}
            />
          </View>
        )}

        {postedBountyId && celebrating && (
          <PostCelebration
            onDone={() => {
              setCelebrating(false);
              releasePublishSignal();
            }}
          />
        )}
      </View>
    </Animated.View>
    </View>
  );
}

export default CreateBountyFlow;
