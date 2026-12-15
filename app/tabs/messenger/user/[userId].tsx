'use client';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { View } from 'react-native';
import { ErrorState } from '../../../../components/ui/error-state';
import { ScreenLoader } from '../../../../components/ui/screen-loader';

import FullChatDetailScreen from 'app/tabs/full-chat-detail-screen';
import { withReplayMask } from 'components/replay-mask';
import { messageService } from '../../../../lib/services/message-service';
import * as supabaseMessaging from '../../../../lib/services/supabase-messaging';
import { inFilter, useRealtimeRefresh } from '../../../../hooks/useRealtimeRefresh';
import { fetchPairJobs } from '../../../../lib/services/pair-jobs';
import {
  buildJobChatThreads,
  splitPairThreads,
  type JobChatThread,
  type PlainChatThread,
} from '../../../../lib/messaging/job-chat-target';
import type { FullConversation } from '../../../../lib/types';
import { getCurrentUserId } from '../../../../lib/utils/data-utils';
import { useAppThemeContext } from '../../../../lib/themes/AppThemeContext';
import { ROUTES } from '../../../../lib/routes';
import { reportError } from '../../../../lib/services/monitoring';
import { normalizeError, type AppError } from '../../../../lib/utils/app-error';

function conversationLoadError(err: unknown): AppError {
  return normalizeError(err, {
    operation: 'conversation.load_with_user',
    workflow: 'messaging',
    kind: 'read',
    category: 'messaging',
    userMessage: "We couldn't load this conversation. Check your connection and try again.",
  });
}

function conversationNotFound(): AppError {
  return normalizeError(
    { status: 404, message: 'Conversation not found' },
    { operation: 'conversation.load_with_user', workflow: 'messaging', category: 'messaging' }
  );
}

interface LoadedConversation {
  conversation: FullConversation;
  /** Each job the two share, with its own thread (where its messages go). */
  jobThreads: JobChatThread[];
  /** Their conversations with no job on them. */
  plainThreads: PlainChatThread[];
}

function UserConversationRoute() {
  const { theme } = useAppThemeContext();
  const { userId } = useLocalSearchParams<{ userId: string }>();
  const router = useRouter();

  const [loaded, setLoaded] = useState<LoadedConversation | null>(null);
  const [loadError, setLoadError] = useState<AppError | null>(null);
  // Bumped by "Try again" to rerun the first load.
  const [attempt, setAttempt] = useState(0);

  /**
   * The conversations AND the jobs behind them. Which thread a message goes
   * to depends on which jobs are live, so the screen waits for both (a failed
   * job read is a failed load, never "no live jobs").
   */
  const withJobs = useCallback(
    async (conversation: FullConversation): Promise<LoadedConversation> => {
      const threads = conversation.threads ?? [
        { id: conversation.realConversationId, bountyId: conversation.bountyId ?? null, createdAt: null },
      ];
      const { tagged, plain } = splitPairThreads(threads);
      const jobs = await fetchPairJobs(tagged.map((t) => String(t.bountyId)));
      const me = String(getCurrentUserId());
      return {
        conversation,
        jobThreads: buildJobChatThreads(tagged, jobs, [me, String(userId)]),
        plainThreads: plain,
      };
    },
    [userId]
  );

  const loadConversation = useCallback(async (): Promise<LoadedConversation | null> => {
    if (!userId) {
      return null;
    }

    // Every conversation they share. A failed read throws (it is not "none"):
    // treating it as none opened the pair-only thread below, which isn't tied
    // to a job, so the next message could land in the wrong job's thread.
    const conv = await messageService.getFullConversationWithUser(userId);
    if (conv) {
      return withJobs(conv);
    }

    // Confirmed: no conversation with them yet — create or get one.
    const created = await messageService.getOrCreateConversation([userId], '', undefined);
    if (!created || !created.id) {
      return null;
    }

    // Load any messages for the created conversation (likely empty)
    const msgs = await messageService.getMessages(created.id).catch(() => []);

    const currentUserId = getCurrentUserId();

    return withJobs({
      id: `full-${currentUserId}-${userId}`,
      realConversationId: created.id,
      backingConversationIds: [created.id],
      threads: [{ id: created.id, bountyId: created.bountyId ?? null, createdAt: null }],
      isGroup: created.isGroup,
      name: created.name ?? 'Conversation',
      participantIds: created.participantIds ?? [currentUserId, userId],
      avatar: created.avatar ?? undefined,
      lastMessage: created.lastMessage ?? undefined,
      updatedAt: created.updatedAt ?? undefined,
      unread: created.unread ?? undefined,
      bountyId: created.bountyId ?? undefined,
      messages: msgs ?? [],
    });
  }, [userId, withJobs]);

  useEffect(() => {
    let mounted = true;

    if (!userId) {
      setLoadError(conversationNotFound());
      return;
    }

    void loadConversation()
      .then(next => {
        if (!mounted) return;
        if (!next) {
          setLoadError(conversationLoadError(new Error('Conversation could not be opened')));
          return;
        }
        setLoaded(next);
        setLoadError(null);
      })
      .catch(err => {
        if (!mounted) return;
        const appError = conversationLoadError(err);
        reportError(appError, { screen: 'messenger/user', recovery: 'retry_offered' });
        setLoadError(appError);
      });

    return () => {
      mounted = false;
    };
  }, [loadConversation, userId, attempt]);

  const conversation = loaded?.conversation ?? null;

  // The jobs' titles and stages, which also decide which thread a message goes to.
  const jobIdsFilter = inFilter(
    'id',
    (loaded?.jobThreads ?? []).map((t) => String(t.bountyId)).sort()
  );
  const jobsSeqRef = useRef(0);
  useRealtimeRefresh({
    topic: `chat-jobs:${userId}`,
    enabled: !!jobIdsFilter,
    watch: jobIdsFilter ? [{ table: 'bounties', filter: jobIdsFilter }] : [],
    onChange: () => {
      if (!conversation) return;
      const seq = ++jobsSeqRef.current;
      withJobs(conversation)
        .then(({ jobThreads }) => {
          if (seq === jobsSeqRef.current) setLoaded((cur) => (cur ? { ...cur, jobThreads } : cur));
        })
        .catch(() => {}); // keeps the jobs on screen
    },
  });
  const backingConversationIds = useMemo(() => {
    if (!conversation) return [];
    return conversation.backingConversationIds?.length
      ? conversation.backingConversationIds
      : [conversation.realConversationId];
  }, [conversation]);
  const backingKey = backingConversationIds.join(',');

  useEffect(() => {
    const currentUserId = getCurrentUserId();
    if (!currentUserId || backingConversationIds.length === 0) return;

    void Promise.all(
      backingConversationIds.map(conversationId =>
        supabaseMessaging.markAsRead(conversationId, currentUserId).catch(() => {})
      )
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the id list, not its identity
  }, [backingKey]);

  useEffect(() => {
    if (!userId || backingConversationIds.length === 0) return;
    let active = true;

    const refreshConversation = async () => {
      // A failed refresh keeps what is on screen: replacing it with a
      // fallback is how a reply could go to the wrong job's thread.
      const refreshed = await loadConversation().catch(err => {
        reportError(
          { ...conversationLoadError(err), severity: 'warning' },
          { screen: 'messenger/user', recovery: 'none' }
        );
        return null;
      });
      if (active && refreshed) {
        setLoaded(refreshed);
      }
    };

    // Every thread with them, including whichever one the screen is sending
    // to: the screen picks a job's thread, so no single one is left to it.
    const unsubscribes = backingConversationIds.map(conversationId =>
      supabaseMessaging.subscribeToMessages(conversationId, () => {
        void refreshConversation();
      })
    );

    return () => {
      active = false;
      unsubscribes.forEach(unsubscribe => unsubscribe());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the id list, not its identity
  }, [backingKey, loadConversation, userId]);

  if (loadError && !loaded) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', backgroundColor: theme.background }}>
        <ErrorState
          error={loadError}
          title={loadError.category === 'unavailable' ? 'Conversation not found' : 'Unable to load conversation'}
          onRetry={() => {
            setLoadError(null);
            setAttempt(n => n + 1);
          }}
          secondaryActionLabel="Back to messages"
          onSecondaryAction={() =>
            router.canGoBack?.() === false ? router.replace(ROUTES.TABS.MESSENGER as any) : router.back()
          }
        />
      </View>
    );
  }

  if (!loaded) {
    return <ScreenLoader />;
  }

  return (
    <FullChatDetailScreen
      conversation={loaded.conversation}
      jobThreads={loaded.jobThreads}
      plainThreads={loaded.plainThreads}
      onBack={() => router.back()}
    />
  );
}

export default withReplayMask(UserConversationRoute);
