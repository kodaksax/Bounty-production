// app/in-progress/[bountyId]/hunter/work-in-progress.tsx - Work in progress stage
import { MaterialIcons } from '@expo/vector-icons';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { FEED_FALLBACK, useSafeBack } from '../../../../hooks/useSafeBack';
import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ErrorState } from '../../../../components/ui/error-state';
import { WorkspaceTopBar } from '../../../../components/poster/workspace-header';
import { HunterDashboardSkeleton } from '../../../../components/ui/skeleton-loaders';
import { WorkflowDisputeModal } from '../../../../components/workflow-dispute-modal';
import { bountyRequestService } from '../../../../lib/services/bounty-request-service';
import { bountyService } from '../../../../lib/services/bounty-service';
import type { Bounty, BountyRequest } from '../../../../lib/services/database.types';
import { disputeService } from '../../../../lib/services/dispute-service';
import { messageService } from '../../../../lib/services/message-service';
import { reportError } from '../../../../lib/services/monitoring';
import { getOrCreateJobThread } from '../../../../lib/services/supabase-messaging';
import { sendOutcome } from '../../../../lib/messaging/send-outcome';
import type { Conversation } from '../../../../lib/types';
import { normalizeError, type AppError } from '../../../../lib/utils/app-error';
import { presentError } from '../../../../lib/utils/present-error';
import { getCurrentUserId } from '../../../../lib/utils/data-utils';
import { formatPublicLocation } from '../../../../lib/utils/public-location';
import { describeJobWhen } from '../../../../lib/utils/job-when';
import { formatExactAddress, useBountyExactLocation } from '../../../../hooks/useBountyExactLocation';
import { TrustSafetyNotice } from '../../../../components/ui/trust-safety-notice';
import { getApplicationSafetyMessage } from '../../../../lib/utils/bounty-lifecycle';
import { useChatSendProtection, useChatSendScope } from '../../../../hooks/use-chat-send-protection';
import { ChatSafetyWarning } from '../../../../components/chat-safety-warning';
import { detectOffPlatformRisk } from '../../../../lib/utils/off-platform-risk';
import { useAppThemeContext } from '../../../../lib/themes/AppThemeContext';
import type { AppTheme } from '../../../../lib/themes/types';
import { withAlpha } from '../../../../lib/utils';
import { showToast } from '../../../../lib/toast';
import { HunterStageScreen } from '../../../../components/hunter/hunter-stage-view';
import { JobAddress } from '../../../../components/hunter/job-address';
import { useHunterHelp } from '../../../../components/hunter/use-hunter-help';
import { CallButton, useCallLauncher } from '../../../../components/calls';
import { callRefreshKey } from '../../../../lib/calls/call-refresh-key';
import { useAuthContext } from '../../../../hooks/use-auth-context';
import { useBountyLifecycle } from '../../../../hooks/useBountyLifecycle';
import { usePayingSlow } from '../../../../hooks/usePayingSlow';
import { useRefreshOnFocus } from '../../../../hooks/useRefreshOnFocus';
import { FOCUS_POLICY } from '../../../../lib/constants/focus-policy';
import { lastPersonMessageAt, resolveHiredPhase } from '../../../../lib/utils/hired-phase';
import { useJobConversation, useJobProblemRecords } from '../../../../hooks/useJobWorkspaceData';
import { useJobStory } from '../../../../hooks/useJobStory';
import { jobStory } from '../../../../lib/utils/job-story-copy';
import { firstName, formatJobAmount } from '../../../../lib/my-jobs/format';
import { useWorksBothSides } from '../../../../lib/my-jobs/side-labels-store';
import { bountyAppTabPath } from '../../../../lib/navigation/bounty-app-tab';
import { trackWorkspacePrimaryTapped } from '../../../../lib/services/focus-analytics';
import { type HunterActionKey } from '../../../../lib/utils/hunter-stage-copy';
import { jobStage } from '../../../../lib/utils/job-stage';
import { withLiveDetails } from '../../../../lib/utils/live-bounty';
import { HelperPayoutSetup } from '../../../../components/wallet/payout-setup-card';
import { calculateHunterEarnings } from '../../../../lib/constants/fees';
import { payoutSetupAmount } from '../../../../lib/wallet/helper-wallet';

const LOAD_CONTEXT = { operation: 'hunter.work.load', workflow: 'bounty', kind: 'read' } as const;

export default function HunterWorkInProgressScreen() {
  const { theme } = useAppThemeContext();
  const styles = React.useMemo(() => makeStyles(theme), [theme]);
  const { bountyId } = useLocalSearchParams<{ bountyId?: string }>();
  const router = useRouter();
  // Push notifications can open this screen with nothing under it; fall
  // back to this bounty's hunter hub rather than leaving back dead.
  const goBack = useSafeBack(
    bountyId ? { pathname: '/in-progress/[bountyId]/hunter', params: { bountyId } } : FEED_FALLBACK
  );
  const insets = useSafeAreaInsets();
  const currentUserId = getCurrentUserId();

  const [loadedBounty, setBounty] = useState<Bounty | null>(null);
  const [request, setRequest] = useState<BountyRequest | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<AppError | null>(null);
  const [messageText, setMessageText] = useState('');
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const confirmSend = useChatSendProtection(conversation?.id);
  const sendInFlightRef = useRef(false);
  const [isSendingMessage, setIsSendingMessage] = useState(false);
  const [progressUpdate, setProgressUpdate] = useState('');
  const [isPostingUpdate, setIsPostingUpdate] = useState(false);
  const [showProgressForm, setShowProgressForm] = useState(false);
  const [showDisputeModal, setShowDisputeModal] = useState(false);
  const [hasActiveDispute, setHasActiveDispute] = useState(false);
  const [activeDisputeId, setActiveDisputeId] = useState<string | null>(null);
  const routeBountyId = React.useMemo(() => {
    const raw = Array.isArray(bountyId) ? bountyId[0] : bountyId;
    return raw && String(raw).trim().length > 0 ? String(raw) : null;
  }, [bountyId]);
  const captureSendScope = useChatSendScope(routeBountyId ?? undefined);

  // The resolved lifecycle (the same one the poster and My Jobs read) drives
  // what this screen says; the loaders below still guard who may see it.
  const { session } = useAuthContext();
  const lifecycle = useBountyLifecycle(routeBountyId, session?.user?.id ?? currentUserId ?? null);
  useRefreshOnFocus(lifecycle.refresh);
  // "Add details" can change the job after hiring; the lifecycle hears about it.
  const bounty = React.useMemo(
    () => withLiveDetails(loadedBounty, lifecycle.bounty),
    [loadedBounty, lifecycle.bounty]
  );
  // bounty.location is only a "City, ST" label; the accepted hunter gets the
  // street address from the access-checked RPC.
  const { exact: exactLocation } = useBountyExactLocation(
    bounty?.id,
    !!bounty && !!currentUserId && String(bounty.accepted_by ?? '') === String(currentUserId),
    lifecycle.bounty?.updated_at
  );
  const exactAddress = formatExactAddress(exactLocation);
  const publicLocation = bounty ? formatPublicLocation(bounty) : null;
  const jobWhen = describeJobWhen(bounty);
  const worksBothSides = useWorksBothSides(currentUserId);
  const jobConversation = useJobConversation({
    viewerId: currentUserId,
    otherId: lifecycle.otherParty.id,
    bountyId: routeBountyId,
    since: (request as { accepted_at?: string | null } | null)?.accepted_at ?? null,
  });
  const problems = useJobProblemRecords(routeBountyId, { cancellation: false, dispute: lifecycle.hasDispute });
  // "The story so far" from the server's event log (H.7 / M.3).
  const jobStoryRead = useJobStory(
    routeBountyId,
    true,
    `${lifecycle.bounty?.status ?? ''}:${lifecycle.submission?.status ?? ''}:${(lifecycle.submission as any)?.revision_count ?? ''}`
  );

  useEffect(() => {
    if (!routeBountyId) {
      setError(normalizeError(new Error('Invalid bounty id'), LOAD_CONTEXT));
      setIsLoading(false);
      return;
    }
    loadData(routeBountyId);
    loadConversation(routeBountyId);
  }, [routeBountyId]);

  const loadData = async (id: string) => {
    try {
      setIsLoading(true);
      setError(null);

      // Load bounty
      const bountyData = await bountyService.getById(id);
      if (!bountyData) {
        // getById also answers null when the read failed, so this is shown
        // as a load that didn't work, never as "not found".
        throw new Error('Job could not be loaded');
      }

      setBounty(bountyData);

      // Check if hunter has an accepted request for this bounty. A failed
      // lookup is an error to retry here: read as "no application" it sent
      // the hired helper away to the apply page.
      const requests = await bountyRequestService.getAll({
        bountyId: id,
        userId: currentUserId,
        throwOnError: true,
      });

      if (requests.length === 0) {
        // No application on this bounty: send them to the read-only view where
        // they can actually apply. The old alert + router.back() dead-ended
        // anyone who arrived from a notification or a shared link.
        router.replace({ pathname: '/bounty/[id]/public', params: { id } });
        return;
      }

      const hunterRequest = requests[0];
      setRequest(hunterRequest);

      // If not accepted yet, go back to apply screen
      if (hunterRequest.status !== 'accepted' || !currentUserId ||
        String(bountyData.accepted_by ?? '') !== String(currentUserId) ||
        bountyData.status !== 'in_progress') {
        router.replace({
          pathname: '/in-progress/[bountyId]/hunter',
          params: { bountyId: id },
        });
        return;
      }
    } catch (err) {
      console.error('Error loading data:', err);
      const appError = normalizeError(err, LOAD_CONTEXT);
      reportError(appError, { screen: 'hunter/work-in-progress', recovery: 'retry_offered' });
      setError(appError);
    } finally {
      setIsLoading(false);
    }
  };

  // Try again re-reads this screen's own load and the shared lifecycle.
  const retryLoad = () => {
    if (!routeBountyId) return;
    void loadData(routeBountyId);
    void lifecycle.refresh();
  };

  const loadConversation = async (idStr: string) => {
    try {
      const conversations = await messageService.getConversations();
      const bountyConv = conversations.find((c) => String(c.bountyId) === idStr);
      setConversation(bountyConv || null);
    } catch (err) {
      console.error('Error loading conversation:', err);
    }
  };

  // This job's thread with the poster on the server. The list read above
  // (messageService.getConversations) is the on-device store, which only
  // holds threads made while the server couldn't be reached, and
  // getOrCreateJobConversation falls back to it: a message written there
  // never reaches the poster. So send to the job's server thread, opening it
  // if there isn't one yet; not reaching the server is an error to show.
  const resolveJobThreadId = async (): Promise<string | null> => {
    if (jobConversation.conversationId) return String(jobConversation.conversationId);
    const viewerId = session?.user?.id ?? currentUserId;
    if (!bounty || !bounty.user_id || !viewerId) return null;
    const thread = await getOrCreateJobThread(String(viewerId), String(bounty.user_id), routeBountyId);
    return thread?.id ? String(thread.id) : null;
  };

  // Only a message the server has is "sent". One queued on this device
  // while offline says so; one refused (too long, empty) keeps the draft.
  // Returns true when the draft can be cleared.
  const showSendOutcome = (result: Parameters<typeof sendOutcome>[0], sentCopy: string): boolean => {
    const outcome = sendOutcome(result);
    if (outcome.kind === 'sent') {
      showToast({ message: sentCopy });
      return true;
    }
    if (outcome.kind === 'queued') {
      showToast({ message: "You're offline. It will send when you're back online.", tone: 'info' });
      return true;
    }
    showToast({ message: outcome.reason || "It wasn't sent. Please try again.", tone: 'error' });
    return false;
  };

  // `sendStarted`: the message itself went out, so a dropped connection
  // leaves it unknown. Before that (opening the thread) nothing was sent.
  const presentSendError = (err: unknown, sendStarted: boolean) => {
    presentError(
      normalizeError(err, {
        operation: sendStarted ? 'message.send' : 'message.open_thread',
        workflow: 'messaging',
        kind: sendStarted ? 'write' : 'read',
        userMessage: "It wasn't sent. Check your connection and try again.",
        unknownOutcomeMessage: "We couldn't confirm it was sent. Check the chat before sending it again.",
      }),
      { screen: 'hunter/work-in-progress', onCheckStatus: openThread }
    );
  };

  const handleSendMessage = async () => {
    const text = messageText.trim();
    if (!text || isSendingMessage || sendInFlightRef.current) return;
    sendInFlightRef.current = true;
    const isCurrentSend = captureSendScope();
    let started = false;
    let sendStarted = false;

    try {
      if (!(await confirmSend(text)) || !isCurrentSend()) return;
      started = true;
      setIsSendingMessage(true);

      // This job's thread with the poster, never an older job's.
      const threadId = await resolveJobThreadId();
      if (!isCurrentSend()) return;
      if (!threadId) {
        Alert.alert('No Conversation', 'No active conversation found for this bounty.');
        return;
      }

      sendStarted = true;
      const result = await messageService.sendMessage(threadId, text);
      if (!isCurrentSend()) return;
      if (!showSendOutcome(result, 'Message sent successfully!')) return;
      // Their own word moves the stage (hired → working, silent → working).
      jobConversation.reload();
      setMessageText('');
    } catch (err) {
      console.error('Error sending message:', err);
      if (isCurrentSend()) presentSendError(err, sendStarted);
    } finally {
      sendInFlightRef.current = false;
      if (started && isCurrentSend()) setIsSendingMessage(false);
    }
  };

  const handlePostProgressUpdate = async () => {
    if (isPostingUpdate || sendInFlightRef.current) return;
    const text = progressUpdate.trim();
    if (!text) {
      Alert.alert('Empty Update', 'Please enter a progress update.');
      return;
    }
    sendInFlightRef.current = true;
    const isCurrentSend = captureSendScope();
    let started = false;
    let sendStarted = false;

    try {
      if (!(await confirmSend(text)) || !isCurrentSend()) return;
      started = true;
      setIsPostingUpdate(true);

      // Send progress update via message, to this job's thread with the
      // poster (opened if there isn't one yet). With nowhere to send it, say
      // so and keep the text: never "posted" for an update that went nowhere.
      const threadId = await resolveJobThreadId();
      if (!isCurrentSend()) return;
      if (!threadId) {
        Alert.alert('No Conversation', 'No active conversation found for this bounty.');
        return;
      }

      sendStarted = true;
      const result = await messageService.sendMessage(
        threadId,
        `📋 Progress Update: ${text}`,
        currentUserId
      );

      if (!isCurrentSend()) return;
      if (!showSendOutcome(result, 'Progress update posted successfully!')) return;
      jobConversation.reload();
      setProgressUpdate('');
      setShowProgressForm(false);
    } catch (err) {
      console.error('Error posting progress update:', err);
      if (isCurrentSend()) presentSendError(err, sendStarted);
    } finally {
      sendInFlightRef.current = false;
      if (started && isCurrentSend()) setIsPostingUpdate(false);
    }
  };

  const handleNext = () => {
    if (routeBountyId) {
      router.push({
        pathname: '/in-progress/[bountyId]/hunter/review-and-verify',
        params: { bountyId: routeBountyId },
      });
    }
  };

  // ── Focus-first: the stage this job is at (H.5 / H.7 / M.3 / X.4) ─────────
  // Approved and paying: "We're confirming the payment" after PAYING_SLOW_AFTER_MS.
  const payingSlow = usePayingSlow(!!lifecycle.state?.paying, routeBountyId);
  // Hired, nothing sent yet: hired / working / silent from this helper's own
  // messages, the same rule the poster's page uses (E2E-04/05).
  const hiredAt = (request as { accepted_at?: string | null } | null)?.accepted_at ?? null;
  const hiredPhase = React.useMemo(() => {
    if (!jobConversation.loaded || !jobConversation.messagesKnown || lifecycle.bounty?.status !== 'in_progress') return null;
    return resolveHiredPhase({
      hiredAt,
      helperLastMessageAt: lastPersonMessageAt(jobConversation.messages, currentUserId),
      thresholdHours: FOCUS_POLICY.silenceThresholdHours,
      now: new Date(),
    });
  }, [jobConversation.loaded, jobConversation.messagesKnown, jobConversation.messages, lifecycle.bounty?.status, hiredAt, currentUserId]);
  const view = React.useMemo(() => {
    if (!bounty || !lifecycle.state) return null;
    return jobStage('hunter', {
      payingSlow,
      hired: hiredPhase,
      cancellation: lifecycle.cancellation ? { requesterType: lifecycle.cancellation.requesterType } : null,
      bounty: bounty as any,
      lifecycle: lifecycle.state,
      posterName: lifecycle.otherParty.name,
      requestStatus: request?.status ?? null,
      submission: lifecycle.submission,
      hasDispute: lifecycle.hasDispute || hasActiveDispute,
      disputeOpenedByViewer: problems.dispute?.initiatorId ? String(problems.dispute.initiatorId) === String(currentUserId) : null,
    }).view;
  }, [bounty, lifecycle.state, lifecycle.otherParty.name, lifecycle.submission, lifecycle.hasDispute, lifecycle.cancellation, hasActiveDispute, request?.status, problems.dispute, currentUserId, payingSlow, hiredPhase]);

  // Work already sent and waiting: that step has its own screen (H.9).
  React.useEffect(() => {
    if (lifecycle.state?.status === 'submitted_for_review' && routeBountyId) {
      router.replace({ pathname: '/in-progress/[bountyId]/hunter/payout', params: { bountyId: routeBountyId } });
    }
  }, [lifecycle.state?.status, routeBountyId, router]);

  const posterFirst = firstName(lifecycle.otherParty.name);

  const openThread = React.useCallback(() => {
    if (!routeBountyId) return;
    router.push({ pathname: '/tabs/bounty-thread/[bountyId]', params: { bountyId: routeBountyId, role: 'hunter' } } as never);
  }, [routeBountyId, router]);

  // Call the poster from the phone's own dialer. This is the page a hired
  // hunter lands on; the server decides when (money held, no open dispute).
  const callPosterId = bounty ? String(bounty.poster_id || bounty.user_id || '') || null : null;
  const call = useCallLauncher({
    bountyId: routeBountyId,
    otherUserId: callPosterId,
    otherName: posterFirst ?? 'the poster',
    jobTitle: bounty?.title ?? null,
    refreshKey: callRefreshKey(lifecycle.bounty ?? bounty, lifecycle.hasDispute || hasActiveDispute),
    jobStatus: lifecycle.bounty?.status ?? bounty?.status ?? null,
    hiredAt,
    onMessage: openThread,
  });

  // The hunter's way out of work they can't finish: a request the poster (or
  // support) approves. Same guards as the job thread.
  const requestCancellation = React.useCallback(() => {
    if (!routeBountyId || !bounty) return;
    if (lifecycle.hasCancellationRequest || bounty.status === 'cancellation_requested') {
      showToast({ message: `Waiting on ${posterFirst ?? 'the poster'} to respond to your request.` });
      return;
    }
    if (lifecycle.hasDispute || hasActiveDispute) {
      Alert.alert('Dispute open', 'A dispute is open for this bounty, so it will be settled there instead.');
      return;
    }
    router.push({ pathname: '/bounty/[id]/cancel', params: { id: routeBountyId } } as never);
  }, [routeBountyId, bounty, lifecycle.hasCancellationRequest, lifecycle.hasDispute, hasActiveDispute, posterFirst, router]);

  const contactSupport = React.useCallback(() => {
    if (!routeBountyId) return;
    router.push({ pathname: '/support/contact', params: { entry: 'hunter_work', bountyId: routeBountyId, bountyTitle: bounty?.title ?? '' } } as never);
  }, [routeBountyId, bounty?.title, router]);

  const heldAmount = bounty && !bounty.is_for_honor ? formatJobAmount(bounty.amount) : null;
  const help = useHunterHelp({
    bountyId: routeBountyId,
    posterName: posterFirst,
    working: true,
    workSubmitted: lifecycle.submission?.status === 'pending',
    disputeOpen: lifecycle.hasDispute || hasActiveDispute,
    heldAmount,
    openThread,
    requestCancellation,
    contactSupport,
  });


  const onAction = React.useCallback(
    async (key: HunterActionKey) => {
      if (!routeBountyId || !view) return;
      if (view.primary?.key === key) trackWorkspacePrimaryTapped({ bountyId: routeBountyId, side: 'doing', screenId: view.screenId, action: key });
      switch (key) {
        case 'back_to_jobs':
          router.replace(bountyAppTabPath('messages', 'inProgress') as never);
          return;
        case 'tell_done':
          handleNext();
          return;
        case 'message':
          openThread();
          return;
        case 'cant_do':
          requestCancellation();
          return;
        case 'respond_cancellation':
          router.push(`/bounty/${routeBountyId}/cancellation-response` as never);
          return;
        case 'see_report':
        case 'add_info':
          if (activeDisputeId || problems.dispute?.id) (router as any).push(`/dispute/${activeDisputeId ?? problems.dispute?.id}`);
          else router.push({ pathname: '/bounty/[id]/dispute', params: { id: routeBountyId, from: 'in-progress' } } as never);
          return;
        default:
          return;
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- handleNext is a plain push to H.8 for this bounty
    [routeBountyId, view, openThread, requestCancellation, activeDisputeId, problems.dispute, router]
  );

  // The stage also waits for the pair's messages (hired / working / silent)
  // and the story's read, so neither paints one version and then changes.
  if (isLoading || lifecycle.isLoading || !jobConversation.loaded || jobStoryRead.status === 'loading') {
    return (
      <HunterDashboardSkeleton topBar={<WorkspaceTopBar onBack={goBack} />} />
    );
  }

  // A failed read says so and offers Try again; it never claims the job is
  // gone, and never sends the hired helper somewhere else.
  const lifecycleFailed = !lifecycle.state && (!!lifecycle.error || lifecycle.notFound);
  if (error || (!view && lifecycleFailed)) {
    const shown = error ?? normalizeError(new Error(lifecycle.error || 'Job could not be loaded'), LOAD_CONTEXT);
    return (
      <View style={[styles.errorContainer, { paddingTop: insets.top }]}>
        <ErrorState
          error={shown}
          title="We couldn't load this job"
          onRetry={routeBountyId ? retryLoad : undefined}
          secondaryActionLabel="Go back"
          onSecondaryAction={goBack}
          style={styles.errorState}
        />
      </View>
    );
  }

  if (!bounty || !request || request.status !== 'accepted' || !currentUserId ||
    String(bounty.accepted_by ?? '') !== String(currentUserId) ||
    bounty.status !== 'in_progress' || !view) {
    // On the way to the step that fits this job (see loadData).
    return <HunterDashboardSkeleton topBar={<WorkspaceTopBar onBack={goBack} />} />;
  }

  const disputeOption = hasActiveDispute
    ? { key: 'view_dispute', label: 'View dispute', icon: 'gavel' as const, onPress: () => (router as any).push(`/dispute/${activeDisputeId}`) }
    : { key: 'open_dispute', label: 'Open a dispute', icon: 'gavel' as const, onPress: () => setShowDisputeModal(true) };

  return (
    <HunterStageScreen
      view={view}
      bounty={bounty as any}
      posterName={lifecycle.otherParty.name}
      worksBothSides={worksBothSides}
      onBack={goBack}
      onAction={(key) => void onAction(key)}
      lastMessage={jobConversation.lastFromOther}
      story={jobStory({
        status: jobStoryRead.status,
        side: 'helper',
        rows: jobStoryRead.rows,
        otherName: lifecycle.otherParty.name,
        firstTalk: jobConversation.firstTalk,
        // Only if the read failed: the job's own records.
        fallback: { postedAt: bounty.created_at, hiredAt },
      })}
      help={help}
      moreExtra={[disputeOption]}
    >
      {/* Chosen for a paid job with nowhere to send the money yet. */}
      {!bounty.is_for_honor ? <HelperPayoutSetup testID="job-payout-setup" amount={payoutSetupAmount(Math.round(calculateHunterEarnings(bounty.amount).net * 100))} /> : null}

      <TrustSafetyNotice message={getApplicationSafetyMessage({
        bounty, viewerId: currentUserId, requestStatus: request.status,
      })} />

      {/* Where and when: what the helper needs to get there. */}
      <View style={styles.infoRow}>
        {exactAddress ? (
          <JobAddress address={exactAddress} street={exactLocation?.location} />
        ) : publicLocation ? (
          <View style={styles.infoItem}>
            <MaterialIcons name="location-on" size={20} color={theme.poster.gt} />
            <Text style={styles.infoText}>{publicLocation}</Text>
          </View>
        ) : null}
        {jobWhen ? (
          <View style={styles.infoItem} accessible accessibilityLabel={`When: ${jobWhen}`} testID="work-when">
            <MaterialIcons name="schedule" size={20} color={theme.poster.gt} />
            <Text style={styles.infoText}>{jobWhen}</Text>
          </View>
        ) : null}
      </View>

      {call.canShow ? (
        <CallButton variant="full" otherName={posterFirst ?? 'the poster'} onPress={() => call.open('job_page')} testID="work-call-poster" />
      ) : null}
      {call.element}

      {/* DESIGN-GAP: H.7 in the handoff has no quick message or progress update;
          both are kept below because their send protection is tested
          (hunter-work-send-protection). */}
      {/* Quick Messaging */}
      {conversation && (
        <View style={styles.section}>
          <Text style={styles.sectionTitle}>Quick message</Text>
          <View style={styles.messageInputContainer}>
            <TextInput
              style={styles.messageInput}
              placeholder="Type a message to the poster..."
              placeholderTextColor={withAlpha(theme.text, 0.4)}
              value={messageText}
              onChangeText={setMessageText}
              multiline
              maxLength={500}
            />
            <TouchableOpacity
              style={[styles.sendButton, !messageText.trim() && styles.sendButtonDisabled]}
              onPress={handleSendMessage}
              disabled={!messageText.trim() || isSendingMessage}
              accessibilityRole="button"
              accessibilityLabel="Send message to poster"
            >
              {isSendingMessage ? (
                <ActivityIndicator size="small" color={theme.onPrimary} />
              ) : (
                <MaterialIcons name="send" size={20} color={theme.onPrimary} />
              )}
            </TouchableOpacity>
          </View>
          <ChatSafetyWarning risk={detectOffPlatformRisk(messageText)} />
        </View>
      )}

      {/* Progress Updates Section */}
      <View style={styles.section}>
        <View style={styles.sectionHeader}>
          <Text style={styles.sectionTitle}>Updates</Text>
          <TouchableOpacity accessibilityRole="button"
            style={styles.addUpdateButton}
            onPress={() => setShowProgressForm(!showProgressForm)}
          >
            <MaterialIcons
              name={showProgressForm ? 'remove' : 'add'}
              size={20}
              color={theme.primaryLight}
            />
            <Text style={styles.addUpdateText}>
              {showProgressForm ? 'Hide' : 'Add update'}
            </Text>
          </TouchableOpacity>
        </View>

        {showProgressForm && (
          <View style={styles.progressFormContainer}>
            <TextInput
              style={styles.progressInput}
              placeholder="Describe your progress..."
              placeholderTextColor={withAlpha(theme.text, 0.4)}
              value={progressUpdate}
              onChangeText={setProgressUpdate}
              multiline
              numberOfLines={4}
              maxLength={500}
            />
            <ChatSafetyWarning risk={detectOffPlatformRisk(progressUpdate)} />
            <TouchableOpacity accessibilityRole="button"
              style={[
                styles.postUpdateButton,
                (!progressUpdate.trim() || isPostingUpdate) && styles.postUpdateButtonDisabled,
              ]}
              onPress={handlePostProgressUpdate}
              disabled={!progressUpdate.trim() || isPostingUpdate}
            >
              {isPostingUpdate ? (
                <ActivityIndicator size="small" color={theme.onPrimary} />
              ) : (
                <>
                  <MaterialIcons name="send" size={18} color={theme.onPrimary} />
                  <Text style={styles.postUpdateButtonText}>Post update</Text>
                </>
              )}
            </TouchableOpacity>
          </View>
        )}
      </View>

      {/* Workflow Dispute Modal */}
      {bounty && routeBountyId && (
        <WorkflowDisputeModal
          visible={showDisputeModal}
          bountyId={routeBountyId}
          bountyTitle={bounty.title}
          initiatorId={currentUserId}
          respondentId={String(bounty.poster_id || bounty.user_id)}
          stage="in_progress"
          onClose={() => setShowDisputeModal(false)}
          onDisputeCreated={(disputeId) => {
            setShowDisputeModal(false);
            setHasActiveDispute(true);
            setActiveDisputeId(disputeId);
            void lifecycle.refresh();
            Alert.alert('Dispute Filed', 'Your dispute has been submitted and the other party has been notified.', [
              { text: 'View Dispute', onPress: () => (router as any).push(`/dispute/${disputeId}`) },
              { text: 'OK' },
            ]);
          }}
        />
      )}
    </HunterStageScreen>
  );
}

function makeStyles(theme: AppTheme) {
  return StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: theme.background,
  },
  errorContainer: {
    flex: 1,
    backgroundColor: theme.background,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
    gap: 16,
  },
  errorState: {
    alignSelf: 'stretch',
  },
  errorText: {
    color: theme.errorText,
    fontSize: 16,
    textAlign: 'center',
  },
  retryButton: {
    backgroundColor: theme.primary,
    paddingHorizontal: 24,
    paddingVertical: 12,
    borderRadius: 8,
  },
  retryButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  backButton: {
    paddingHorizontal: 24,
    paddingVertical: 12,
  },
  backButtonText: {
    color: theme.primaryLight,
    fontSize: 16,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 16,
    gap: 12,
    borderBottomWidth: 1,
    borderBottomColor: withAlpha(theme.primary, 0.1),
  },
  backIcon: {
    padding: 4,
  },
  headerTitle: {
    color: theme.text,
    fontSize: 20,
    fontWeight: '600',
  },
  scrollView: {
    flex: 1,
  },
  content: {
    padding: 16,
    gap: 20,
  },
  bountyCard: {
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
  },
  bountyHeader: {
    flexDirection: 'row',
    gap: 12,
    marginBottom: 12,
  },
  avatarPlaceholder: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: withAlpha(theme.primary, 0.3),
    justifyContent: 'center',
    alignItems: 'center',
  },
  bountyInfo: {
    flex: 1,
  },
  bountyTitle: {
    color: theme.text,
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 4,
  },
  postedTime: {
    color: theme.primaryLight,
    fontSize: 12,
  },
  amountContainer: {
    alignItems: 'flex-end',
  },
  amount: {
    color: theme.primaryLight,
    fontSize: 24,
    fontWeight: '700',
  },
  honorBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: theme.primary,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
  },
  honorText: {
    color: theme.onPrimary,
    fontSize: 12,
    fontWeight: '600',
  },
  sectionTitle: {
    color: theme.primaryLight,
    fontSize: 14,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  section: {
    gap: 12,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  addUpdateButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: theme.surfaceSecondary,
  },
  addUpdateText: {
    color: theme.primaryLight,
    fontSize: 13,
    fontWeight: '600',
  },
  progressFormContainer: {
    gap: 12,
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 12,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
  },
  progressInput: {
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 12,
    padding: 12,
    color: theme.text,
    fontSize: 14,
    minHeight: 100,
    textAlignVertical: 'top',
    borderWidth: 1,
    borderColor: theme.borderSubtle,
  },
  postUpdateButton: {
    backgroundColor: theme.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    paddingVertical: 12,
    borderRadius: 12,
  },
  postUpdateButtonDisabled: {
    backgroundColor: withAlpha(theme.primary, 0.5),
  },
  postUpdateButtonText: {
    color: theme.onPrimary,
    fontSize: 14,
    fontWeight: '600',
  },
  progressHint: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    backgroundColor: withAlpha(theme.primary, 0.1),
    borderRadius: 8,
  },
  progressHintText: {
    color: theme.primaryLight,
    fontSize: 12,
    flex: 1,
  },
  completeButton: {
    backgroundColor: theme.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 16,
    borderRadius: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 5,
    marginBottom: 12,
  },
  completeButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  messageInputContainer: {
    flexDirection: 'row',
    gap: 12,
    alignItems: 'flex-end',
  },
  messageInput: {
    flex: 1,
    backgroundColor: theme.surfaceSecondary,
    borderRadius: 12,
    padding: 12,
    color: theme.text,
    fontSize: 14,
    minHeight: 48,
    maxHeight: 120,
    borderWidth: 1,
    borderColor: theme.borderSubtle,
  },
  sendButton: {
    backgroundColor: theme.primary,
    width: 48,
    height: 48,
    borderRadius: 24,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sendButtonDisabled: {
    backgroundColor: withAlpha(theme.primary, 0.5),
  },
  contextPanel: {
    backgroundColor: theme.surface,
    borderRadius: 12,
    padding: 16,
    gap: 8,
  },
  contextTitle: {
    color: theme.primaryLight,
    fontSize: 14,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  contextText: {
    color: withAlpha(theme.text, 0.9),
    fontSize: 14,
    lineHeight: 20,
  },
  expandText: {
    color: theme.primaryLight,
    fontSize: 14,
    fontWeight: '600',
    marginTop: 4,
  },
  infoRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 16,
  },
  infoItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  infoText: {
    color: withAlpha(theme.text, 0.8),
    fontSize: 14,
  },
  nextButton: {
    backgroundColor: theme.primary,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 16,
    borderRadius: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 4,
    elevation: 5,
  },
  nextButtonText: {
    color: theme.onPrimary,
    fontSize: 16,
    fontWeight: '600',
  },
  disputeButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 14,
    borderRadius: 12,
    backgroundColor: withAlpha(theme.warning, 0.15),
    borderWidth: 1,
    borderColor: withAlpha(theme.warning, 0.3),
  },
  disputeButtonText: {
    color: theme.warningText,
    fontSize: 14,
    fontWeight: '600',
  },
});
}
