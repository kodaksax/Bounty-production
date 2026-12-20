/**
 * Loads everything one bounty thread (My Bounties tab) renders: the bounty,
 * the application between this hunter and poster, the latest completion
 * submission, any cancellation / dispute, the counterpart's profile and the
 * DM conversation between the two of them.
 *
 * Read-only by design. Every action the thread offers goes through the same
 * services the old expandable cards called — this hook only keeps the derived
 * cards fresh, including via realtime so the other party's move lands in the
 * thread without a refresh (the "taking turns" feel).
 */
import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BountyRequestWithDetails } from 'lib/services/bounty-request-service';
import { bountyRequestService } from 'lib/services/bounty-request-service';
import { bountyService } from 'lib/services/bounty-service';
import { cancellationService } from 'lib/services/cancellation-service';
import type { CompletionSubmission } from 'lib/services/completion-service';
import { completionService } from 'lib/services/completion-service';
import { getBountyPaymentSettlementStates } from 'lib/services/bounty-payments-service';
import type { Bounty } from 'lib/services/database.types';
import { disputeService } from 'lib/services/dispute-service';
import * as supabaseMessaging from 'lib/services/supabase-messaging';
import { fetchPublicPeople, usableName } from 'lib/services/public-names';
import type { BountyDispute, Conversation } from 'lib/types';
import type { BountyThreadEvent, BountyThreadRole } from 'lib/utils/bounty-thread-events';
import { buildBountyThreadEvents } from 'lib/utils/bounty-thread-events';
import { normalizeReadError } from 'lib/utils/read-error';
import { PAYING_POLL_MS, PAYING_POLL_STOP_MS } from 'lib/utils/stage-progress';
import { isOpenJob, isUntaggedThread, type PairJob } from 'lib/messaging/pair-job-threads';
import { fetchPairJobs } from 'lib/services/pair-jobs';
import { JOB_CHAT_COPY } from 'lib/utils/job-chat-copy';
import { useRealtimeRefresh } from './useRealtimeRefresh';

export interface BountyThreadCounterpart {
  id: string;
  /**
   * Their public name. Null when it couldn't be found: callers say "your
   * helper" / "the poster", never a stored placeholder like '@user_unknown'
   * or a made-up "Hunter".
   */
  name: string | null;
  avatar: string | null;
}

interface UseBountyThreadArgs {
  bountyId: string;
  role: BountyThreadRole;
  viewerId: string | null;
  /** Poster side: the hunter this thread is with. Hunter side: ignored (the poster). */
  counterpartId?: string | null;
}

/** The 1:1 conversations the viewer has with `counterpartId`. */
function pairConversations(
  conversations: Conversation[],
  viewerId: string | null | undefined,
  counterpartId: string | null | undefined
): Conversation[] {
  if (!viewerId || !counterpartId) return [];
  return conversations.filter(c => {
    if (c.isGroup) return false;
    const parts = (c.participantIds || []).map(String);
    return parts.includes(String(viewerId)) && parts.includes(String(counterpartId));
  });
}

/**
 * This job's conversation with the counterpart, or null. Never another job's:
 * the two can share several jobs, each with its own thread, and falling back
 * to "any conversation the two share" showed one job's messages under
 * another job's header (Whole-Job Test, 2026-11-24). With none yet, the
 * screen offers to start this job's thread.
 */
export function findPairConversation(
  conversations: Conversation[],
  viewerId: string | null | undefined,
  counterpartId: string | null | undefined,
  bountyId: string
): Conversation | null {
  return (
    pairConversations(conversations, viewerId, counterpartId).find(
      c => String(c.bountyId) === String(bountyId)
    ) ?? null
  );
}

/** Another job the two share that is still going, for "Your other job with Lee ›". */
export interface OtherPairJob {
  bountyId: string;
  title: string;
  /** The viewer's side on that job. */
  role: BountyThreadRole;
}

/**
 * The other jobs the viewer shares with the counterpart that aren't over,
 * newest first. `jobs` are the records behind the pair's job threads.
 */
export function otherOpenPairJobs(
  pairThreads: readonly Conversation[],
  jobs: readonly PairJob[],
  viewerId: string,
  bountyId: string
): OtherPairJob[] {
  const threadJobIds = new Set(
    pairThreads.filter(c => !isUntaggedThread(c)).map(c => String(c.bountyId))
  );
  return jobs
    .filter(j => threadJobIds.has(j.bountyId) && j.bountyId !== String(bountyId) && isOpenJob(j))
    .sort((a, b) => (b.createdAt ?? '').localeCompare(a.createdAt ?? ''))
    .map(j => ({
      bountyId: j.bountyId,
      title: j.title ?? JOB_CHAT_COPY.untitledJob,
      role: String(j.posterId) === String(viewerId) ? 'poster' : 'hunter',
    }));
}

export function useBountyThread({ bountyId, role, viewerId, counterpartId }: UseBountyThreadArgs) {
  const [bounty, setBounty] = useState<Bounty | null>(null);
  const [request, setRequest] = useState<BountyRequestWithDetails | null>(null);
  const [submission, setSubmission] = useState<CompletionSubmission | null>(null);
  const [readyAt, setReadyAt] = useState<string | null>(null);
  const [cancellation, setCancellation] = useState<Awaited<
    ReturnType<typeof cancellationService.getCancellationByBountyId>
  > | null>(null);
  const [dispute, setDispute] = useState<BountyDispute | null>(null);
  const [conversation, setConversation] = useState<Conversation | null>(null);
  const [counterpart, setCounterpart] = useState<BountyThreadCounterpart | null>(null);
  const [otherJobs, setOtherJobs] = useState<OtherPairJob[]>([]);
  // Poster side, open bounty: how many pending offers the WHOLE bounty has, so
  // the banner says "3 hunters applied" rather than counting only this
  // thread's hunter. Same definition as the job page and the Inbox (pending
  // bounty_requests). Null when not applicable or the read failed.
  const [pendingOfferCount, setPendingOfferCount] = useState<number | null>(null);
  const [paymentState, setPaymentState] = useState<'released' | 'pending' | 'unknown' | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    if (!bountyId) return;
    const seq = ++loadSeq.current;
    const stale = () => seq !== loadSeq.current;
    try {
      setError(null);
      // throwOnError: a failed read is "couldn't load", never "no longer
      // available". Only a confirmed missing row says the bounty is gone.
      const b = await bountyService.getById(bountyId, { throwOnError: true });
      if (stale()) return;
      if (!b) {
        setError('This bounty is no longer available.');
        return;
      }
      setBounty(b);
      const isCompleted = b.status === 'completed' || (b.status === 'archived' && !!(b as any).completed_at);
      const architectureVersion = Number((b as any).payment_architecture_version ?? 1);
      const settlementRead =
        isCompleted && architectureVersion >= 2
          ? getBountyPaymentSettlementStates([String(b.id)]).then((states) => states.get(String(b.id)) ?? 'unknown').catch(() => 'unknown' as const)
          : Promise.resolve(isCompleted ? 'released' as const : null);

      const posterId = String(b.poster_id || b.user_id || '');
      const otherId =
        role === 'poster' ? String(counterpartId || b.accepted_by || '') : posterId;

      // The application between this hunter and this bounty.
      const hunterId = role === 'poster' ? otherId : String(viewerId || '');
      const countsOffers = role === 'poster' && b.status === 'open';
      const [reqs, sub, cancel, disp, convs, profile, pendingOffers, settlement] = await Promise.all([
        hunterId
          ? bountyRequestService
              .getAllWithDetails({ bountyId: String(b.id), userId: hunterId })
              .catch(() => [] as BountyRequestWithDetails[])
          : Promise.resolve([] as BountyRequestWithDetails[]),
        b.accepted_by ? completionService.getSubmission(String(b.id)) : Promise.resolve(null),
        cancellationService.getCancellationByBountyId(String(b.id)).catch(() => null),
        disputeService.getDisputeByBountyId(String(b.id)).catch(() => null),
        viewerId
          ? supabaseMessaging.fetchConversations(String(viewerId)).catch(() => [] as Conversation[])
          : Promise.resolve([] as Conversation[]),
        // public_profiles, not userProfileService.getProfile: that one can
        // answer with a locally cached profile, including the viewer's own.
        otherId
          ? fetchPublicPeople([otherId]).then((m) => m.get(otherId) ?? null).catch(() => null)
          : Promise.resolve(null),
        countsOffers
          ? bountyRequestService
              .getAll({ bountyId: String(b.id), status: 'pending' })
              .then(list => (Array.isArray(list) ? list.length : null))
              .catch(() => null)
          : Promise.resolve(null),
        settlementRead,
      ]);
      if (stale()) return;

      const mine = (reqs || []).find(
        r => String((r as any).hunter_id ?? (r as any).user_id) === hunterId
      );
      setRequest(mine ?? null);
      setPendingOfferCount(pendingOffers);
      setPaymentState(settlement);
      setSubmission(sub);
      setCancellation(cancel);
      setDispute(disp);
      setConversation(findPairConversation(convs, viewerId, otherId, String(b.id)));
      // Their other jobs together that are still going, for the link under
      // the job strip. Read after the thread, and left out if it fails: the
      // link only adds a way in, so it never claims there are none.
      const pairThreads = pairConversations(convs, viewerId, otherId);
      const otherJobIds = pairThreads
        .filter(c => !isUntaggedThread(c) && String(c.bountyId) !== String(b.id))
        .map(c => String(c.bountyId));
      if (viewerId && otherJobIds.length > 0) {
        void fetchPairJobs(otherJobIds)
          .then(jobs => {
            if (!stale()) setOtherJobs(otherOpenPairJobs(pairThreads, jobs, String(viewerId), String(b.id)));
          })
          .catch(() => {
            if (!stale()) setOtherJobs([]);
          });
      } else {
        setOtherJobs([]);
      }
      if (otherId) {
        // Never bounties.username: it is a copy that defaults to '@user_unknown'.
        setCounterpart({
          id: otherId,
          name: profile?.name ?? usableName((mine as any)?.profile?.username) ?? null,
          avatar: profile?.avatar || (mine as any)?.profile?.avatar || null,
        });
      } else {
        setCounterpart(null);
      }

      if (b.accepted_by) {
        const ready = await completionService.getReady(String(b.id)).catch(() => null);
        if (!stale()) setReadyAt(ready?.ready_at ?? null);
      }
    } catch (e) {
      if (!stale()) {
        setError(normalizeReadError(e, { operation: 'bounty_thread.load', workflow: 'bounty' }).message);
      }
    } finally {
      if (!stale()) setLoading(false);
    }
  }, [bountyId, role, viewerId, counterpartId]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  // Coming back from a dispute / cancellation / payout screen — reload so the
  // card for whatever just happened is there.
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      load();
    }, [load])
  );

  // Live turn-taking: the other party's move (apply, hire, submit, review,
  // cancel) re-derives the thread immediately. A cancellation request changes
  // the bounty's status, so it arrives through `bounties`. Don't add
  // bounty_cancellations or bounty_payments here: they aren't published, and
  // one unpublished table silences the whole channel.
  useRealtimeRefresh({
    topic: `bounty-thread:${bountyId}`,
    enabled: !!bountyId,
    watch: [
      { table: 'bounties', filter: `id=eq.${bountyId}` },
      { table: 'bounty_requests', filter: `bounty_id=eq.${bountyId}` },
    ],
    onChange: load,
  });

  // A card payment settles after the job is finished, in a table that isn't
  // published, and nothing on the job row changes. So while the answer can
  // still change, ask for just that, for a limited time. After that, coming
  // back to the thread reads it again.
  const settling = paymentState === 'pending' || paymentState === 'unknown';
  useEffect(() => {
    if (!settling || !bountyId) return;
    const id = String(bountyId);
    const startedAt = Date.now();
    let active = true;
    let reading = false;
    const timer = setInterval(() => {
      if (Date.now() - startedAt >= PAYING_POLL_STOP_MS) {
        clearInterval(timer);
        return;
      }
      if (reading) return;
      reading = true;
      getBountyPaymentSettlementStates([id])
        .then(states => {
          const next = states.get(id);
          if (active && next) setPaymentState(next);
        })
        // A failed read says nothing new: keep what is on screen.
        .catch(() => {})
        .finally(() => {
          reading = false;
        });
    }, PAYING_POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [settling, bountyId]);

  useEffect(() => {
    if (!bountyId) return;
    let unsubSubmission: (() => void) | undefined;
    try {
      unsubSubmission = completionService.subscribeSubmission(bountyId, next => setSubmission(next));
    } catch {
      unsubSubmission = undefined;
    }
    return () => {
      try {
        unsubSubmission?.();
      } catch {
        /* best-effort */
      }
    };
  }, [bountyId]);

  const events: BountyThreadEvent[] = useMemo(() => {
    if (!bounty) return [];
    return buildBountyThreadEvents({
      role,
      viewerId,
      bounty: bounty as any,
      request: request
        ? {
            id: String(request.id),
            status: request.status,
            hunter_id: (request as any).hunter_id ?? (request as any).user_id ?? null,
            message: request.message ?? null,
            rejection_source: (request as any).rejection_source ?? null,
            created_at: request.created_at,
            updated_at: request.updated_at ?? null,
            accepted_at: (request as any).accepted_at ?? null,
            rejected_at: (request as any).rejected_at ?? null,
          }
        : null,
      submission: submission
        ? {
            ...(submission as any),
            proof_items: Array.isArray(submission.proof_items) ? submission.proof_items : [],
          }
        : null,
      // cancellationService returns the camelCase domain shape.
      cancellation: cancellation
        ? {
            id: cancellation.id,
            status: cancellation.status,
            requester_type: cancellation.requesterType,
            reason: cancellation.reason ?? null,
            response_message: cancellation.responseMessage ?? null,
            created_at: cancellation.createdAt,
            updated_at: cancellation.resolvedAt ?? cancellation.updatedAt ?? null,
          }
        : null,
      dispute: dispute
        ? {
            id: dispute.id,
            status: dispute.status,
            initiatorId: dispute.initiatorId,
            reason: dispute.reason,
            createdAt: dispute.createdAt,
            resolvedAt: dispute.resolvedAt ?? null,
          }
        : null,
    });
  }, [bounty, request, submission, cancellation, dispute, role, viewerId]);

  const hasActiveDispute = !!dispute && (dispute.status === 'open' || dispute.status === 'under_review');

  return {
    bounty,
    request,
    submission,
    readyAt,
    cancellation,
    dispute,
    hasActiveDispute,
    conversation,
    setConversation,
    otherJobs,
    counterpart,
    pendingOfferCount,
    paymentState,
    events,
    loading,
    error,
    refresh: load,
  };
}
