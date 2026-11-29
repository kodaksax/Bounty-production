'use client';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Text, View } from 'react-native';
import { ScreenLoader } from '../../../../components/ui/screen-loader';

import FullChatDetailScreen from 'app/tabs/full-chat-detail-screen';
import { withReplayMask } from 'components/replay-mask';
import { messageService } from '../../../../lib/services/message-service';
import * as supabaseMessaging from '../../../../lib/services/supabase-messaging';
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
  const [error, setError] = useState(false);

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

    // Try to fetch a merged/full conversation (may be null if no messages exist)
    const conv = await messageService.getFullConversationWithUser(userId);
    if (conv) {
      return withJobs(conv);
    }

    // No existing full conversation with messages — create or get a realtime conversation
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
      setError(true);
      return;
    }

    void loadConversation()
      .then(next => {
        if (!mounted) return;
        if (!next) {
          setError(true);
          return;
        }
        setLoaded(next);
        setError(false);
      })
      .catch(() => {
        if (mounted) setError(true);
      });

    return () => {
      mounted = false;
    };
  }, [loadConversation, userId]);

  const conversation = loaded?.conversation ?? null;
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
      const refreshed = await loadConversation().catch(() => null);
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

  if (error) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
        <Text style={{ color: theme.primaryLight }}>Unable to load conversation.</Text>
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
