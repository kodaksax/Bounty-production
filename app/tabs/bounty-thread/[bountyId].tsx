/**
 * A bounty thread in the My Bounties tab: the DM between a hunter and a poster
 * about one bounty, with each workflow step rendered as an interactive card
 * (see components/bounty-inbox/interactive-message-card.tsx) between the
 * ordinary messages.
 *
 * Params:
 *   bountyId — the bounty.
 *   role     — 'hunter' (My Work) or 'poster' (My Bounties).
 *   with     — poster side only: the hunter this thread is with. Omitted for an
 *              open bounty nobody has applied to yet.
 *
 * Every action routes to the code path that already owned it — the accept /
 * reject hooks, completionService, PosterReviewModal, the dispute and
 * cancellation screens — so this screen changes presentation, not behaviour.
 */
import { MaterialIcons } from '@expo/vector-icons';
import { NavigationContext } from '@react-navigation/native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { ScreenLoader } from '../../../components/ui/screen-loader';
import { AcceptFundingGate } from '../../../components/accept-funding-gate';
import { InteractiveMessageCard } from '../../../components/bounty-inbox/interactive-message-card';
import { JobStrip, PinnedNextStep } from '../../../components/bounty-inbox/job-thread-bits';
import { SubmitWorkSheet } from '../../../components/bounty-inbox/submit-work-sheet';
import { PosterReviewModal } from '../../../components/poster-review-modal';
import { useAuthContext } from '../../../hooks/use-auth-context';
import { useAcceptFunding } from '../../../hooks/useAcceptFunding';
import { useAcceptRequest } from '../../../hooks/useAcceptRequest';
import { useApplicationDecisionVisit } from '../../../hooks/useApplicationDecisionVisit';
import { useBountyThread } from '../../../hooks/useBountyThread';
import { useClosedOffers, useHireTime, useJobConversation } from '../../../hooks/useJobWorkspaceData';
import { FOCUS_POLICY } from '../../../lib/constants/focus-policy';
import { lastPersonMessageAt, resolveHiredPhase } from '../../../lib/utils/hired-phase';
import { HUNTER_THREAD_COPY, hunterThreadPoster } from '../../../lib/utils/hunter-stage-copy';
import { jobStage } from '../../../lib/utils/job-stage';
import { describeJobWhen } from '../../../lib/utils/job-when';
import { POSTER_THREAD_COPY, posterThreadHelper } from '../../../lib/utils/poster-stage-copy';
import { SHARED_THREAD_SCREEN } from '../../../lib/utils/shared-job-copy';
import { useRejectRequest } from '../../../hooks/useRejectRequest';
import { useValidUserId } from '../../../hooks/useValidUserId';
import { ErrorBoundary } from '../../../lib/error-boundary';
import { discardApplication, withdrawApplication } from '../../../lib/services/application-withdrawal';
import { bountyAppTabPath } from '../../../lib/navigation/bounty-app-tab';
import { bountyRequestService } from '../../../lib/services/bounty-request-service';
import * as supabaseMessaging from '../../../lib/services/supabase-messaging';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../lib/themes/types';
import type { Conversation } from '../../../lib/types';
import { resolveBountyLifecycle } from '../../../lib/utils/bounty-lifecycle';
import { describePinnedCard, selectPinnedThreadCard } from '../../../lib/utils/bounty-thread-events';
import { calculateHunterEarnings } from '../../../lib/constants/fees';
import { firstName, formatJobAmount } from '../../../lib/my-jobs/format';
import type {
  BountyThreadAction,
  BountyThreadEvent,
  BountyThreadRole,
} from '../../../lib/utils/bounty-thread-events';
import { hideBountyForHunter } from '../../../lib/utils/hunter-hidden-bounties';
import { bountyHoldsUnreleasedEscrow, isPhase2Bounty, isV3Bounty } from '../../../lib/utils/payment-architecture';
import { useWallet } from '../../../lib/wallet-context';
import { ChatDetailScreen, type ChatTimelineItem } from '../chat-detail-screen';
import { withAlpha } from '../../../lib/utils';
import { JOB_CHAT_COPY } from '../../../lib/utils/job-chat-copy';
import { showToast } from '../../../lib/toast';
import { bountyService } from '../../../lib/services/bounty-service';
import { inferThreadRole, parseThreadRole } from '../../../lib/utils/bounty-thread-role';
import { jobPagePopCount, popAction } from '../../../lib/navigation/job-page-below';
import { PosterButton } from '../../../components/poster/poster-button';
import { CallButton, useCallLauncher } from '../../../components/calls';
import { callRefreshKey } from '../../../lib/calls/call-refresh-key';

/** Same words, ignoring case, spacing and a final full stop. */
function sameSentence(a: string | null | undefined, b: string | null | undefined): boolean {
  const norm = (t: string | null | undefined) => (t ?? '').trim().replace(/\s+/g, ' ').replace(/\.$/, '').toLowerCase();
  return !!norm(a) && norm(a) === norm(b);
}

export default function BountyThreadRoute() {
  return (
    <ErrorBoundary boundaryName="bounty_thread">
      <ThreadRoleGate />
    </ErrorBoundary>
  );
}

/**
 * A link without ?role (pasted, or an old notification) used to open the
 * helper's side for everyone (Whole-Job Test rerun 2026-11-29). The role now
 * comes from the job and the signed-in user; if the job can't be read, the
 * viewer picks. Links that pass a role go straight through.
 */
function ThreadRoleGate() {
  const params = useLocalSearchParams<{ bountyId: string; role?: string; with?: string }>();
  const role = parseThreadRole(params.role);
  const bountyId = String(params.bountyId ?? '');
  const router = useRouter();
  const { isLoading: authLoading } = useAuthContext();
  const viewerId = useValidUserId();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);
  const [failed, setFailed] = useState(false);

  const open = useCallback(
    (next: 'poster' | 'hunter', withId?: string | null) => {
      const nextParams: Record<string, string> = { bountyId, role: next };
      if (next === 'poster' && withId) nextParams.with = withId;
      router.replace({ pathname: '/tabs/bounty-thread/[bountyId]', params: nextParams } as never);
    },
    [bountyId, router]
  );

  useEffect(() => {
    if (role || authLoading || !bountyId) return;
    let active = true;
    (async () => {
      try {
        const bounty = await bountyService.getById(bountyId);
        if (!active) return;
        if (!bounty) throw new Error('not found');
        const posterId = (bounty as any).poster_id ?? null;
        const acceptedBy = bounty.accepted_by ? String(bounty.accepted_by) : null;
        const isParty =
          !!viewerId &&
          [posterId, bounty.user_id, acceptedBy].some((id) => id != null && String(id) === String(viewerId));
        const requests =
          viewerId && !isParty ? await bountyRequestService.getAll({ bountyId, userId: viewerId }) : [];
        if (!active) return;
        const inferred = inferThreadRole({
          viewerId,
          posterId,
          userId: bounty.user_id,
          acceptedBy,
          hasApplication: requests.length > 0,
        });
        if (inferred === 'none') {
          // Not a party to this job: the job router decides what they see.
          router.replace({ pathname: '/bounty/[id]', params: { id: bountyId } } as never);
        } else {
          open(inferred, inferred === 'poster' ? acceptedBy : null);
        }
      } catch {
        if (active) setFailed(true);
      }
    })();
    return () => {
      active = false;
    };
  }, [role, authLoading, bountyId, viewerId, router, open]);

  if (role) return <BountyThreadScreen />;
  if (!failed) return <ScreenLoader label="Opening the chat…" />;
  return (
    <View style={s.rolePicker} testID="thread-role-picker">
      <Text style={s.rolePickerTitle} accessibilityRole="header">
        Which side of this job are you on?
      </Text>
      <Text style={s.rolePickerText}>{"We couldn't tell from the link."}</Text>
      <PosterButton label="I posted this job" kind="secondary" onPress={() => open('poster')} testID="thread-role-poster" />
      <PosterButton label="I'm helping with this job" kind="secondary" onPress={() => open('hunter')} testID="thread-role-hunter" />
    </View>
  );
}

const noop = () => {};

function BountyThreadScreen() {
  const params = useLocalSearchParams<{ bountyId: string; role?: string; with?: string }>();
  const bountyId = String(params.bountyId ?? '');
  // ThreadRoleGate only renders this with a role in the link.
  const role: BountyThreadRole = params.role === 'poster' ? 'poster' : 'hunter';
  const router = useRouter();
  // The tabs stack's navigation; its parent is the root stack, where the job
  // page sits below this chat when the chat was opened from it.
  const navigation = useContext(NavigationContext) as
    | { getParent?: () => { getState?: () => unknown; dispatch: (a: unknown) => void } | undefined }
    | undefined;
  const viewerId = useValidUserId();
  const { theme } = useAppThemeContext();
  const s = useMemo(() => makeStyles(theme), [theme]);

  const thread = useBountyThread({
    bountyId,
    role,
    viewerId: viewerId ?? null,
    counterpartId: role === 'poster' ? params.with ?? null : null,
  });
  const { bounty, request, submission, counterpart, events, hasActiveDispute, dispute, cancellation, paymentState } = thread;
  // The bounty's real pending-offer count (the job page and Inbox count the
  // same rows), replacing a hard-coded 1. If that read failed, this thread's
  // own pending offer is the one thing known for sure, so it never says 0
  // while an offer is on screen. The bounty_requests realtime subscription
  // reloads it after any accept, pass or withdrawal.
  const thisOfferPending = role === 'poster' && request?.status === 'pending';
  const posterOfferCount =
    role !== 'poster'
      ? 0
      : Math.max(thread.pendingOfferCount ?? 0, thisOfferPending ? 1 : 0);

  const [busyEventId, setBusyEventId] = useState<string | null>(null);
  const [showSubmit, setShowSubmit] = useState(false);
  const [showReview, setShowReview] = useState(false);
  const [startingChat, setStartingChat] = useState(false);

  // ---- Accept / reject (poster) — the same hooks the Requests list used ----
  const { refreshFromApi } = useWallet();
  const { session } = useAuthContext();
  const refreshWallet = useCallback(async () => {
    if (!session?.access_token) return;
    await refreshFromApi(session.access_token, { silent: true, force: true });
  }, [session?.access_token, refreshFromApi]);
  const { gate: acceptFundingGate, ensureFunded, handleAcceptFailure } = useAcceptFunding();
  const bountyRequests = useMemo(() => (request ? [request] : []), [request]);
  const reload = thread.refresh;
  const reloadForRequests = useCallback(async () => reload(), [reload]);
  // The shared accept/reject hooks report unexpected failures through
  // setError (the old list rendered it as a banner); surface them here.
  const [localError, setLocalError] = useState<string | null>(null);
  useEffect(() => {
    if (!localError) return;
    Alert.alert(SHARED_THREAD_SCREEN.somethingWrong, localError);
    setLocalError(null);
  }, [localError]);

  const { handleAcceptRequest } = useAcceptRequest({
    currentUserId: viewerId ?? undefined,
    bountyRequests,
    myBounties: bounty ? [bounty] : [],
    setBountyRequests: noop as any,
    setMyBounties: noop as any,
    setInProgressBounties: noop as any,
    setIsLoading: noop as any,
    setError: setLocalError,
    loadMyBounties: reload,
    loadInProgress: reload,
    loadRequestsForMyBounties: reloadForRequests,
    setActiveScreen: () => router.back(),
    ensureFunded,
    refreshWallet,
    handleAcceptFailure,
    showSuccessAlert: false,
  });
  const { handleRejectRequest } = useRejectRequest({
    bountyRequests,
    setBountyRequests: noop as any,
    setIsLoading: noop as any,
    setError: setLocalError,
  });

  // application_viewed on arrival, application_dismissed if the poster leaves
  // without accepting, passing or messaging (acceptance root-cause analytics).
  const { markEngaged } = useApplicationDecisionVisit({
    request,
    enabled: role === 'poster' && request?.status === 'pending',
  });

  // ---- New-card pop-in: cards present on first load stay put, except the
  // one waiting on the viewer, which pops to draw the eye. ----
  const seenIds = useRef<Set<string> | null>(null);
  const [popIds, setPopIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (events.length === 0) return;
    if (seenIds.current === null) {
      seenIds.current = new Set(events.map(e => e.id));
      setPopIds(new Set(events.filter(e => e.yourTurn).map(e => e.id)));
      return;
    }
    const fresh = events.filter(e => !seenIds.current!.has(e.id)).map(e => e.id);
    if (fresh.length) {
      fresh.forEach(id => seenIds.current!.add(id));
      setPopIds(prev => new Set([...prev, ...fresh]));
    }
  }, [events]);

  // The other person's public name (useBountyThread reads public_profiles),
  // null when it couldn't be found. The screen waits for the first load, so
  // a name is never guessed while it's being looked up; a missing one reads
  // "your helper" / "the poster", never "Your hunter" or '@user_unknown'.
  const otherName = counterpart?.name ?? null;
  const other = role === 'poster' ? posterThreadHelper(otherName) : hunterThreadPoster(otherName);
  const counterpartName = other.Name;
  const isAcceptedHunter =
    role === 'hunter' && !!bounty?.accepted_by && String(bounty.accepted_by) === String(viewerId);
  const isWorking = bounty?.status === 'in_progress' || bounty?.status === 'cancellation_requested';

  // ---- Cancellation (helper only) ----
  // A problem report is no longer started from the chat: "See the job" opens
  // the job page, whose "What's going on?" sheet has the report options.
  const requestCancellation = useCallback(() => {
    if (!bounty) return;
    if (bounty.status === 'cancellation_requested' || cancellation?.status === 'pending') {
      showToast({ message: HUNTER_THREAD_COPY.waitingOnReply(other.name) });
      return;
    }
    if (hasActiveDispute) {
      Alert.alert(HUNTER_THREAD_COPY.reportOpenTitle, HUNTER_THREAD_COPY.reportOpenBody);
      return;
    }
    if (!isAcceptedHunter || bounty.status !== 'in_progress') {
      Alert.alert(HUNTER_THREAD_COPY.cancelNotYetTitle, HUNTER_THREAD_COPY.cancelNotYetBody);
      return;
    }
    router.push({ pathname: '/bounty/[id]/cancel', params: { id: String(bounty.id) } } as never);
  }, [bounty, cancellation?.status, other.name, hasActiveDispute, isAcceptedHunter, router]);

  // ---- Card actions ----
  const onCardAction = useCallback(
    async (action: BountyThreadAction, event: BountyThreadEvent, choice?: 'accept' | 'decline') => {
      if (!bounty) return;
      const id = String(bounty.id);
      switch (action) {
        case 'accept_or_decline': {
          if (!request) return;
          if (choice === 'accept') {
            markEngaged('accept');
            setBusyEventId(event.id);
            try {
              await handleAcceptRequest(request.id);
            } finally {
              setBusyEventId(null);
              reload();
            }
            return;
          }
          Alert.alert(POSTER_THREAD_COPY.sayNoTitle(other.name), POSTER_THREAD_COPY.sayNoBody(other.Name), [
            { text: POSTER_THREAD_COPY.sayNoKeep, style: 'cancel' },
            {
              text: POSTER_THREAD_COPY.sayNoConfirm,
              style: 'destructive',
              onPress: async () => {
                markEngaged('decline');
                setBusyEventId(event.id);
                try {
                  await handleRejectRequest(request.id);
                  const remaining = await bountyRequestService
                    .getAll({ bountyId: id, userId: counterpart?.id })
                    .catch(() => null);
                  if (remaining && remaining.length === 0) router.back();
                  else reload();
                } finally {
                  setBusyEventId(null);
                }
              },
            },
          ]);
          return;
        }
        case 'withdraw':
          Alert.alert(HUNTER_THREAD_COPY.withdrawTitle, HUNTER_THREAD_COPY.withdrawBody(other.Name), [
            { text: 'Cancel', style: 'cancel' },
            {
              text: HUNTER_THREAD_COPY.withdrawConfirm,
              style: 'destructive',
              onPress: async () => {
                setBusyEventId(event.id);
                try {
                  await withdrawApplication({ bountyId: id, currentUserId: viewerId ?? undefined, surface: 'inbox' });
                  router.back();
                } catch (err: any) {
                  Alert.alert(HUNTER_THREAD_COPY.withdrawFailed, err?.message || HUNTER_THREAD_COPY.tryAgain);
                } finally {
                  setBusyEventId(null);
                }
              },
            },
          ]);
          return;
        case 'dismiss':
          Alert.alert(HUNTER_THREAD_COPY.removeTitle, HUNTER_THREAD_COPY.removeBody, [
            { text: 'Cancel', style: 'cancel' },
            {
              text: HUNTER_THREAD_COPY.removeConfirm,
              style: 'destructive',
              onPress: async () => {
                try {
                  if (request?.status === 'rejected') {
                    await discardApplication({ bountyId: id, currentUserId: viewerId ?? undefined, surface: 'inbox' });
                  } else {
                    await hideBountyForHunter(viewerId, id);
                  }
                  router.back();
                } catch (err: any) {
                  Alert.alert(HUNTER_THREAD_COPY.removeFailed, err?.message || HUNTER_THREAD_COPY.tryAgain);
                }
              },
            },
          ]);
          return;
        case 'submit_work':
        case 'resubmit_work':
          setShowSubmit(true);
          return;
        case 'review_and_pay':
          setShowReview(true);
          return;
        case 'view_payout':
          router.push({ pathname: '/in-progress/[bountyId]/hunter/payout', params: { bountyId: id } } as never);
          return;
        case 'respond_cancellation':
          router.push(`/bounty/${id}/cancellation-response` as never);
          return;
        case 'view_cancellation':
          showToast({ message: (role === 'poster' ? POSTER_THREAD_COPY : HUNTER_THREAD_COPY).waitingOnReply(other.name) });
          return;
        case 'view_dispute':
          if (dispute) router.push(`/dispute/${dispute.id}` as never);
          return;
        case 'see_job_money':
          // The job page's money box (in its first screenful) says where the money is.
          router.push({ pathname: '/postings/[bountyId]', params: { bountyId: id } } as never);
          return;
      }
    },
    [bounty, request, counterpart?.id, other, role, dispute, handleAcceptRequest, handleRejectRequest, markEngaged, reload, router, viewerId]
  );

  // Focus-first M.1–M.3 / H.6: one card is pinned above the message box —
  // the viewer's next step, or what they are waiting on. Only that card has
  // a button, so it is drawn in the timeline without one.
  const pinned = useMemo(() => selectPinnedThreadCard(events, role), [events, role]);

  const timelineItems: ChatTimelineItem[] = useMemo(() => {
    if (!bounty) return [];
    return events.map(e => ({
      id: `bounty-card:${e.id}`,
      createdAt: e.at,
      render: () => (
        <InteractiveMessageCard
          key={e.id}
          event={e}
          role={role}
          bounty={bounty}
          counterpartName={otherName}
          paymentState={paymentState}
          animateIn={popIds.has(e.id)}
          busy={busyEventId === e.id}
          onAction={onCardAction}
          hideAction={pinned?.mode === 'your_turn' && pinned.event.id === e.id}
          superseded={!!e.superseded}
        />
      ),
    }));
  }, [bounty, events, role, otherName, paymentState, popIds, busyEventId, onCardAction, pinned]);

  // ---- Conversation (this job's thread with them) ----
  const canStartChat = !!counterpart && (role === 'poster' || isAcceptedHunter);
  const startChat = useCallback(async () => {
    if (!viewerId || !counterpart || !bounty) return;
    setStartingChat(true);
    try {
      const conv = await supabaseMessaging.getOrCreateJobThread(
        String(viewerId),
        String(counterpart.id),
        String(bounty.id)
      );
      thread.setConversation(conv);
    } catch {
      // Not the raw error: plain words and a way to try again.
      Alert.alert(SHARED_THREAD_SCREEN.couldNotOpenChatTitle, SHARED_THREAD_SCREEN.couldNotOpenChatBody, [
        { text: SHARED_THREAD_SCREEN.notNow, style: 'cancel' },
        { text: SHARED_THREAD_SCREEN.tryAgain, onPress: () => void startChatRef.current?.() },
      ]);
    } finally {
      setStartingChat(false);
    }
  }, [viewerId, counterpart, bounty, thread]);
  // "Try again" in the failure alert calls the latest startChat.
  const startChatRef = useRef<(() => Promise<void>) | null>(null);
  startChatRef.current = startChat;

  const conversation: Conversation = useMemo(
    () =>
      thread.conversation ?? {
        id: `bounty-thread-${bountyId}`,
        isGroup: false,
        name: otherName ?? '',
        bountyId,
        participantIds: counterpart && viewerId ? [String(viewerId), counterpart.id] : viewerId ? [String(viewerId)] : [],
      },
    [thread.conversation, bountyId, counterpart, otherName, viewerId]
  );

  const lifecycle = useMemo(() => {
    if (!bounty) return null;
    return resolveBountyLifecycle({
      bounty: bounty as any,
      role,
      viewerId: viewerId ?? null,
      requestStatus: role === 'hunter' ? request?.status ?? null : null,
      requestRejectionSource: (request as any)?.rejection_source ?? null,
      submissionStatus: submission?.status ?? null,
      submissionIsMine: !!submission && String(submission.hunter_id) === String(viewerId),
      applicationCount: posterOfferCount,
      hasDispute: hasActiveDispute,
      hasCancellationRequest: cancellation?.status === 'pending',
      cancellationRequestedByRole: cancellation?.requesterType ?? null,
      otherPartyName: otherName,
      submittedAt: submission?.submitted_at ?? null,
      reviewEscalatedAt: submission?.review_escalated_at ?? null,
      // The same money rule as the job page and My Jobs (useBountyLifecycle,
      // useMyJobsData): without it the chat said "Released" for a release
      // the page still showed as settling.
      paymentState: bountyHoldsUnreleasedEscrow(bounty as any) ? 'held' : 'released',
    });
  }, [bounty, role, viewerId, request, submission, hasActiveDispute, cancellation, otherName, posterOfferCount]);

  // ---- The stage, in the job page's own words (E2E-13) ----
  // The status row says what the job page says: the same mapper
  // (describePosterStage / describeHunterStage), fed by the same reads the
  // job pages make for a hired job: the hire time, the pair's own messages
  // and whose offers closed, so "hired", "working" and "quiet" are never
  // guessed. It shows a loading bar until those reads are in.
  const helperId = bounty?.accepted_by ? String(bounty.accepted_by) : null;
  const posterId = bounty ? String(bounty.poster_id || bounty.user_id || '') || null : null;
  const hiredWorking = !!helperId && bounty?.status === 'in_progress' && (role === 'poster' || isAcceptedHunter);
  const posterHire = useHireTime(role === 'poster' && hiredWorking && bounty ? String(bounty.id) : null, helperId);
  const helperHiredAt = (request as { accepted_at?: string | null } | null)?.accepted_at ?? null;
  const hiredAt = role === 'poster' ? posterHire.at : helperHiredAt;
  const pairConversation = useJobConversation({
    viewerId: viewerId ?? null,
    otherId: role === 'poster' ? helperId : posterId,
    bountyId: bounty ? String(bounty.id) : null,
    enabled: hiredWorking,
    since: hiredAt,
  });
  const closedOffers = useClosedOffers(bounty ? String(bounty.id) : null, role === 'poster' && hiredWorking);
  const hiredReady =
    !hiredWorking ||
    (pairConversation.loaded && (role === 'poster' ? posterHire.loaded && closedOffers.ready : true));
  const hiredPhase = useMemo(() => {
    if (!hiredWorking || !pairConversation.loaded || !pairConversation.messagesKnown) return null;
    return resolveHiredPhase({
      hiredAt,
      helperLastMessageAt: lastPersonMessageAt(pairConversation.messages, helperId),
      thresholdHours: FOCUS_POLICY.silenceThresholdHours,
      now: new Date(),
    });
  }, [hiredWorking, pairConversation.loaded, pairConversation.messagesKnown, pairConversation.messages, hiredAt, helperId]);
  // The thread's name is the hired helper's name only when the thread is with them.
  const hiredHelperName =
    role === 'poster' && counterpart?.id && helperId && String(counterpart.id) === helperId ? otherName : null;
  const disputeOpenedByViewer = dispute?.initiatorId ? String(dispute.initiatorId) === String(viewerId) : null;
  const openCancellation = cancellation?.status === 'pending' ? cancellation : null;
  const stageView = useMemo(() => {
    if (!bounty || !lifecycle || thread.loading || !hiredReady) return null;
    if (role === 'poster') {
      return jobStage('poster', {
        bounty: bounty as any,
        lifecycle,
        helperName: hiredHelperName,
        applicantCount: posterOfferCount,
        submission,
        hasDispute: hasActiveDispute,
        disputeOpenedByViewer,
        // Only an open request: the thread also loads a declined or accepted
        // one for its timeline cards.
        cancellation: openCancellation
          ? {
              requesterType: openCancellation.requesterType,
              reason: openCancellation.reason,
              refundAmount: openCancellation.refundAmount ?? null,
              refundPercentage: openCancellation.refundPercentage ?? null,
            }
          : null,
        // The chat shows the stage line, not the money line, so it never asks
        // the server whether an open job was charged.
        openJobCharge: null,
        // Null until the phase's reads are in: jobStage then says "hired".
        hired: hiredPhase ? { ...hiredPhase, hiredAt, othersClosed: closedOffers.names } : null,
        hiredAt,
      }).view;
    }
    return jobStage('hunter', {
      bounty: bounty as any,
      lifecycle,
      posterName: otherName,
      requestStatus: request?.status ?? null,
      requestRejectionSource: (request as any)?.rejection_source ?? null,
      submission,
      hasDispute: hasActiveDispute,
      disputeOpenedByViewer,
      cancellation: openCancellation ? { requesterType: openCancellation.requesterType } : null,
      hired: hiredPhase ? { phase: hiredPhase.phase, silentSince: hiredPhase.silentSince } : null,
    }).view;
  }, [bounty, lifecycle, thread.loading, hiredReady, role, hiredHelperName, posterOfferCount, submission, hasActiveDispute, disputeOpenedByViewer, openCancellation, hiredPhase, hiredAt, closedOffers.names, otherName, request]);

  // ---- Calls (poster <-> hired helper, phone to phone) ----
  // Whether calling is possible is the server's call (rpc_call_availability):
  // before the hire, before the job's money is held, with an applicant, or
  // after the job closed, no button.
  // "Send a message" from the call sheet just closes it: the chat is here.
  const callOtherId = role === 'poster' ? (counterpart?.id ? String(counterpart.id) : params.with ?? null) : posterId;
  const callName = firstName(otherName) ?? other.name;
  const call = useCallLauncher({
    bountyId,
    otherUserId: callOtherId,
    otherName: callName,
    jobTitle: bounty?.title ?? null,
    refreshKey: callRefreshKey(bounty, hasActiveDispute),
    surface: 'thread_header',
    jobStatus: bounty?.status ?? null,
    hiredAt,
    onMessage: () => {},
  });

  // The pay-at-accept gate takes over the screen while open, exactly as on
  // the old Requests list.
  if (acceptFundingGate.active) {
    return <AcceptFundingGate gate={acceptFundingGate} onLeavePending={() => router.replace(bountyAppTabPath('messages', 'myPostings') as never)} />;
  }

  // The first load brings the job and the other person's name together, so
  // nothing renders a name before it is known.
  if (thread.loading) {
    return <ScreenLoader />;
  }

  if (!bounty) {
    return (
      <View style={[s.center, { backgroundColor: theme.background }]}>
        <MaterialIcons name="error-outline" size={36} color={theme.textSecondary} />
        <Text style={s.centerText}>{thread.error || SHARED_THREAD_SCREEN.notLoaded}</Text>
        <TouchableOpacity onPress={() => router.back()} style={s.centerBtn} accessibilityRole="button">
          <Text style={s.centerBtnText}>{SHARED_THREAD_SCREEN.goBack}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const cancelPending = bounty.status === 'cancellation_requested' || cancellation?.status === 'pending';
  const seeJob = role === 'poster' ? POSTER_THREAD_COPY.seeJob : HUNTER_THREAD_COPY.seeJob;

  const openWorkspace = () => {
    // Back to this job's page if the chat was opened from it, rather than a
    // second copy on top (Whole-Job Test rerun 2026-11-29).
    const root = navigation?.getParent?.();
    const pops = jobPagePopCount(root?.getState?.() as never, { role, bountyId: String(bounty.id) });
    if (root && pops) {
      root.dispatch(popAction(pops));
      return;
    }
    router.push(
      (role === 'poster'
        ? { pathname: '/postings/[bountyId]', params: { bountyId: String(bounty.id) } }
        : { pathname: '/in-progress/[bountyId]/hunter', params: { bountyId: String(bounty.id) } }) as never
    );
  };

  const otherFirst = firstName(otherName) ?? other.name;
  const describedPin = pinned
    ? describePinnedCard(pinned, role, firstName(otherName) ?? '', {
        amount: bounty.is_for_honor ? null : formatJobAmount(bounty.amount),
        takeHome: bounty.is_for_honor ? null : formatJobAmount(calculateHunterEarnings(bounty.amount).net),
      })
    : null;
  // Waiting on a hired helper: the job page's words, never "working on it"
  // for a helper who hasn't said a word (E2E-04/05).
  const jobPageCopy =
    describedPin && pinned?.mode === 'waiting' && pinned.event.kind === 'hired' && role === 'poster' && stageView
      ? { ...describedPin, title: stageView.now, text: stageView.money?.text ?? null }
      : describedPin;
  // The status row under the header already says stageView.now ("Ana is
  // working on your job."). A waiting card with the same sentence said it
  // twice on one screen (#1099), so it keeps its label and money line only,
  // and isn't shown when that leaves nothing to add.
  const pinnedCopy =
    jobPageCopy && stageView && sameSentence(jobPageCopy.title, stageView.now)
      ? { ...jobPageCopy, title: '' }
      : jobPageCopy;
  const pinnedSaysSomething =
    !!pinnedCopy && (!!pinnedCopy.title || !!pinnedCopy.text || (pinned?.mode === 'your_turn' && !!pinnedCopy.button));
  const aboveComposer =
    pinned && pinnedCopy && pinnedSaysSomething ? (
      <PinnedNextStep
        copy={pinnedCopy}
        yourTurn={pinned.mode === 'your_turn'}
        busy={busyEventId === pinned.event.id}
        onPress={pinned.event.action ? () => void onCardAction(pinned.event.action!, pinned.event) : undefined}
      />
    ) : null;

  const topBanner = (
    <View style={s.banner}>
      <JobStrip
        input={{
          role,
          viewerId: viewerId ?? null,
          counterpartId: counterpart?.id ?? null,
          bounty,
          counterpartName: otherFirst,
          paymentState,
          moneyKind: stageView?.money?.kind ?? null,
        }}
        // Once the job is over there is no time left to keep.
        when={bounty.status === 'open' || isWorking ? describeJobWhen(bounty) : null}
        onOpenJob={openWorkspace}
      />
      {thread.otherJobs.length > 0 && counterpart ? (
        <View style={s.otherJobs} testID="thread-other-jobs">
          <Text style={s.otherJobsHeading}>
            {JOB_CHAT_COPY.otherJobsWith(otherFirst, thread.otherJobs.length)}
          </Text>
          {thread.otherJobs.map(job => (
            <TouchableOpacity
              key={job.bountyId}
              style={s.otherJobRow}
              accessibilityRole="link"
              accessibilityLabel={JOB_CHAT_COPY.openOtherJob(job.title)}
              onPress={() => {
                const params: Record<string, string> = { bountyId: job.bountyId, role: job.role };
                if (job.role === 'poster') params.with = counterpart.id;
                router.push({ pathname: '/tabs/bounty-thread/[bountyId]', params } as never);
              }}
            >
              <Text style={s.otherJobTitle} numberOfLines={3}>
                {job.title}
              </Text>
              <MaterialIcons name="chevron-right" size={24} color={theme.primaryLight} />
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
      <View style={s.bannerTop}>
        {stageView ? (
          // The job page's "what's happening" sentence for this stage
          // ("3 people want to help.", "Ana is your helper.").
          <Text style={s.bannerText} numberOfLines={3} testID="thread-stage-line">
            {stageView.now}
          </Text>
        ) : (
          <View
            style={s.bannerLoading}
            accessible
            accessibilityRole="progressbar"
            accessibilityLabel="Loading where the job is"
            testID="thread-stage-loading"
          />
        )}
        <Text style={s.bannerAmount}>{formatJobAmount(bounty.amount, bounty.is_for_honor)}</Text>
      </View>
      {/* Editing, cancelling and reporting a problem all live on the job
          page (its "What's going on?" sheet has the report options), so the
          chat links there instead of repeating them. The poster's row held
          only "See the job", a third way to the job under the strip's "Job"
          and the header button, so it's the helper's alone (golden-path
          experience audit 2026-12-11). */}
      {role === 'hunter' ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.toolRow}>
          <ToolChip icon="assignment" label={seeJob} onPress={openWorkspace} theme={theme} />
          <ToolChip
            icon={cancelPending ? 'hourglass-empty' : 'cancel'}
            label={cancelPending ? HUNTER_THREAD_COPY.cancelPending : HUNTER_THREAD_COPY.requestCancel}
            tone="warning"
            dimmed={!isAcceptedHunter || !isWorking || hasActiveDispute}
            onPress={requestCancellation}
            theme={theme}
          />
        </ScrollView>
      ) : null}
    </View>
  );

  const messageLabel =
    role === 'poster' ? POSTER_THREAD_COPY.messageButton(other.name) : HUNTER_THREAD_COPY.messageButton(other.name);
  const composerOverride = thread.conversation ? undefined : canStartChat ? (
    <TouchableOpacity
      style={s.startChat}
      onPress={startChat}
      disabled={startingChat}
      accessibilityRole="button"
      accessibilityLabel={messageLabel}
    >
      {startingChat ? (
        <ActivityIndicator color="#fff" />
      ) : (
        <>
          <MaterialIcons name="chat-bubble" size={18} color="#fff" />
          <Text style={s.startChatText}>{messageLabel}</Text>
        </>
      )}
    </TouchableOpacity>
  ) : (
    <View style={s.lockedComposer}>
      <MaterialIcons name="lock-outline" size={18} color={theme.textSecondary} />
      <Text style={s.lockedText}>
        {role === 'poster' ? POSTER_THREAD_COPY.noOffersComposer : HUNTER_THREAD_COPY.lockedComposer(other.name)}
      </Text>
    </View>
  );

  return (
    <>
      <ChatDetailScreen
        key={conversation.id}
        conversation={conversation}
        onBack={() => router.back()}
        // The thread knows who it is with; the header never falls back to
        // the conversation's participants (which showed the viewer's own name).
        headerTitle={otherName ?? other.Name}
        headerSubtitle={bounty.title}
        headerRight={
          <View style={s.headerActions}>
            {call.canShow ? (
              <CallButton variant="icon" otherName={callName} onPress={() => call.open('thread_header')} testID="thread-call-button" />
            ) : null}
            <TouchableOpacity
              onPress={openWorkspace}
              style={s.headerButton}
              accessibilityRole="button"
              accessibilityLabel={seeJob}
            >
              <MaterialIcons name="info-outline" size={24} color={theme.text} />
            </TouchableOpacity>
          </View>
        }
        topBanner={topBanner}
        timelineItems={timelineItems}
        composerOverride={composerOverride}
        aboveComposer={aboveComposer}
        onMessageSent={() => markEngaged('message')}
        // The server's own messages ("Applied to this bounty.", "Accepted the
        // application.", "Submitted the work for review.", "Released the
        // payment.") each repeat a timeline card built from the same row.
        hideServerMessages
      />

      {call.element}

      {role === 'hunter' && (
        <SubmitWorkSheet
          visible={showSubmit}
          bountyId={String(bounty.id)}
          bountyTitle={bounty.title}
          hunterId={viewerId ?? null}
          posterFirst={firstName(otherName)}
          hasDispute={hasActiveDispute}
          sentBack={
            submission?.status === 'revision_requested'
              ? {
                  message: submission.message ?? '',
                  proofItems: Array.isArray(submission.proof_items) ? submission.proof_items : [],
                  sentAt: submission.submitted_at,
                }
              : null
          }
          onClose={() => setShowSubmit(false)}
          onSubmitted={reload}
        />
      )}

      {role === 'poster' && (
        <PosterReviewModal
          visible={showReview}
          bountyId={String(bounty.id)}
          hunterId={String(bounty.accepted_by || counterpart?.id || '')}
          hunterName={counterpartName}
          bountyAmount={bounty.amount || 0}
          isForHonor={!!bounty.is_for_honor}
          architecture={isV3Bounty(bounty) ? 'v3' : isPhase2Bounty(bounty) ? 'v2' : 'v1'}
          onClose={() => setShowReview(false)}
          onComplete={() => {
            setShowReview(false);
            reload();
          }}
        />
      )}
    </>
  );
}

function ToolChip({
  icon,
  label,
  onPress,
  tone,
  dimmed,
  theme,
}: {
  icon: keyof typeof MaterialIcons.glyphMap;
  label: string;
  onPress: () => void;
  tone?: 'danger' | 'warning';
  dimmed?: boolean;
  theme: AppTheme;
}) {
  const color =
    tone === 'danger'
      ? theme.isDark ? '#fca5a5' : '#dc2626'
      : tone === 'warning'
        ? theme.isDark ? '#fcd34d' : '#b45309'
        : theme.isDark ? '#1FAE49' : theme.primary;
  return (
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: dimmed }}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 14,
        minHeight: 48,
        borderRadius: 999,
        backgroundColor: theme.surfaceSecondary,
        borderWidth: 1,
        borderColor: theme.border,
        opacity: dimmed ? 0.5 : 1,
      }}
    >
      <MaterialIcons name={icon} size={18} color={color} />
      <Text style={{ color, fontSize: 15, fontWeight: '700' }}>{label}</Text>
    </TouchableOpacity>
  );
}

function makeStyles(t: AppTheme) {
  return StyleSheet.create({
    rolePicker: { flex: 1, justifyContent: 'center', padding: 24, gap: 12, backgroundColor: t.background },
    rolePickerTitle: { color: t.text, fontSize: 22, fontWeight: '800' },
    rolePickerText: { color: t.textSecondary, fontSize: 16 },
    center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24, gap: 12 },
    centerText: { color: t.textSecondary, fontSize: 15, textAlign: 'center' },
    centerBtn: { paddingHorizontal: 18, paddingVertical: 10, borderRadius: 999, backgroundColor: t.primary },
    centerBtnText: { color: '#fff', fontWeight: '700' },
    banner: {
      paddingTop: 10,
      paddingBottom: 8,
      gap: 8,
      backgroundColor: t.background,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: t.border,
    },
    bannerTop: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 16,
    },
    otherJobs: { paddingHorizontal: 16, gap: 4 },
    otherJobsHeading: { color: t.textSecondary, fontSize: 15, fontWeight: '600' },
    otherJobRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: 48,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 12,
      backgroundColor: t.surfaceSecondary,
    },
    otherJobTitle: { flex: 1, color: t.primaryLight, fontSize: 17, fontWeight: '600' },
    bannerText: { flex: 1, color: t.text, fontSize: 15, fontWeight: '600' },
    // Loading bar where the stage line goes, one line of text tall.
    bannerLoading: { flex: 1, height: 16, borderRadius: 6, backgroundColor: t.surfaceSecondary },
    headerButton: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center' },
    headerActions: { flexDirection: 'row', alignItems: 'center' },
    bannerAmount: { color: t.primaryLight, fontSize: 16, fontWeight: '800' },
    toolRow: { gap: 8, paddingHorizontal: 16 },
    startChat: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 8,
      minHeight: 56,
      borderRadius: t.radius.lg,
      backgroundColor: t.primary,
      borderWidth: 1,
      borderColor: withAlpha(t.primary, 0.6),
      ...t.shadows.brand,
    },
    startChatText: { color: '#fff', fontSize: 17, fontWeight: '700' },
    lockedComposer: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      padding: 14,
      borderRadius: 16,
      backgroundColor: t.surfaceSecondary,
    },
    lockedText: { flex: 1, color: t.textSecondary, fontSize: 15, lineHeight: 21 },
  });
}
