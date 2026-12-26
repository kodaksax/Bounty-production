import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CACHE_KEYS } from '../lib/services/cached-data-service';
import * as supabaseMessaging from '../lib/services/supabase-messaging';
import type { Conversation } from '../lib/types';
import { normalizeError } from '../lib/utils/app-error';
import { getCurrentUserId } from '../lib/utils/data-utils';
import { logger } from '../lib/utils/error-logger';
import { useCachedData } from './useCachedData';
import { useForegroundRefresh } from './useForegroundRefresh';

interface UseConversationsResult {
  conversations: Conversation[];
  loading: boolean;
  isValidating: boolean;
  isStale?: boolean;
  error: string | null;
  refresh: () => Promise<Conversation[] | null>;
  markAsRead: (conversationId: string) => Promise<void>;
  deleteConversation: (conversationId: string) => Promise<void>;
  totalUnreadCount: number;
}

export function useConversations(): UseConversationsResult {
  const currentUserId = getCurrentUserId();
  // Check if we have a valid authenticated user (not the fallback ID)
  const hasValidUser = !!(
    currentUserId && currentUserId !== '00000000-0000-0000-0000-000000000001'
  );

  const cacheKey = useMemo(() => {
    // Cache must be scoped to the current user so a previous account's
    // conversations cannot leak into the new session (see "Staging inbox
    // dataleak").
    if (hasValidUser && currentUserId) {
      return CACHE_KEYS.CONVERSATIONS_LIST(currentUserId);
    }
    return 'conversations_guest';
  }, [hasValidUser, currentUserId]);

  const fetchFn = useCallback(async () => {
    if (!hasValidUser) return [];
    // Throws on a failed read so it isn't mistaken for an empty inbox ("No
    // Messages Yet"). useCachedData still shows this user's saved list when
    // there is one, and reports the error when there isn't.
    return supabaseMessaging.fetchConversations(currentUserId, { throwOnError: true });
  }, [currentUserId, hasValidUser]);

  const {
    data: fetchedConversations,
    isLoading: loading,
    isValidating,
    error: fetchError,
    refetch,
    setData: setCachedConversations,
    isStale,
  } = useCachedData<Conversation[]>(cacheKey, fetchFn, { enabled: hasValidUser });

  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [error, setError] = useState<string | null>(null);

  // Sync state with cached data
  useEffect(() => {
    if (fetchedConversations) {
      setConversations(fetchedConversations);
    }
  }, [fetchedConversations]);

  useEffect(() => {
    setError(
      fetchError
        ? normalizeError(fetchError, {
            operation: 'conversations.load',
            workflow: 'messaging',
            category: 'messaging',
            userMessage: "We couldn't load your messages. Check your connection and try again.",
          }).message
        : null
    );
  }, [fetchError]);

  const fetchConversations = useCallback(async (): Promise<Conversation[] | null> => {
    return refetch();
  }, [refetch]);

  const markAsRead = async (conversationId: string) => {
    // Optimistic update
    setConversations(prev =>
      prev.map(conv => (conv.id === conversationId ? { ...conv, unread: 0 } : conv))
    );

    try {
      await supabaseMessaging.markAsRead(conversationId, currentUserId);
    } catch (err) {
      // Revert on error: the unread badge comes back from the server.
      await fetchConversations();
    }
  };

  const deleteConversation = async (conversationId: string) => {
    // Optimistic update
    setConversations(prev => prev.filter(conv => conv.id !== conversationId));

    try {
      await supabaseMessaging.softDeleteConversation(conversationId, currentUserId);
    } catch (err) {
      setError(
        normalizeError(err, {
          operation: 'conversation.delete',
          workflow: 'messaging',
          kind: 'write',
          idempotent: true,
          category: 'messaging',
          userMessage: "We couldn't delete that conversation. Please try again.",
        }).message
      );
      // Revert on error
      await fetchConversations();
      // Rethrow so callers (e.g. a merged-row delete awaiting several
      // backing conversations) can detect the partial failure instead of
      // reporting success.
      throw err;
    }
  };

  // Memoized so callers can safely use it as an effect dependency. The
  // messenger screens (app/tabs/messenger/index.tsx) list it in useEffect
  // dependency arrays; an unstable identity re-ran those effects on every
  // render.
  const refresh = useCallback(
    async (): Promise<Conversation[] | null> => fetchConversations(),
    [fetchConversations]
  );

  // Realtime doesn't replay what arrived while the app was in the background.
  useForegroundRefresh(() => {
    if (hasValidUser) {
      refetch().catch(err => logger.error('Error refetching conversations on foreground', { error: err }));
    }
  });

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;

    // Check if we have a valid authenticated user (not the fallback ID)
    const isValidUser = currentUserId && currentUserId !== '00000000-0000-0000-0000-000000000001';

    const init = async () => {
      // Only initialize if we have a valid user
      if (!isValidUser) {
        setConversations([]); // Clear conversations when no user
        return;
      }

      // Subscribe to Realtime updates. The returned function is scoped to this
      // listener alone — it won't tear down the shared channel out from under
      // another mounted screen subscribed to the same user's conversations.
      unsubscribe = supabaseMessaging.subscribeToConversations(currentUserId, () => {
        // Refetch conversations on any update (SWR will update UI)
        refetch().catch(err =>
          logger.error('Error refetching conversations on notification', { error: err })
        );
      });
    };

    init();

    return () => {
      unsubscribe?.();
    };
  }, [currentUserId, refetch]); // Only depend on currentUserId and refetch

  // New messages, for this user's conversations only. The ids come from the
  // loaded list (not the optimistic one, so deleting a chat doesn't refetch it
  // back) and are sorted, so a chat moving to the top doesn't resubscribe.
  const conversationIdsKey = useMemo(
    () =>
      hasValidUser && fetchedConversations
        ? fetchedConversations.map(conv => conv.id).sort().join(',')
        : null,
    [fetchedConversations, hasValidUser]
  );
  // Whose list was loaded before this one: a later list (a chat was added) has
  // to catch up on what arrived while switching. An empty inbox counts.
  const loadedFor = useRef<string | null>(null);

  useEffect(() => {
    if (conversationIdsKey === null) return;
    const catchUpOnJoin = loadedFor.current === currentUserId;
    loadedFor.current = currentUserId;
    if (!conversationIdsKey) return;
    return supabaseMessaging.subscribeToConversationRows(
      conversationIdsKey.split(','),
      () => {
        refetch().catch(err =>
          logger.error('Error refetching conversations on new message', { error: err })
        );
      },
      { catchUpOnJoin }
    );
  }, [conversationIdsKey, currentUserId, refetch]);

  const totalUnreadCount = useMemo(
    () => conversations.reduce((sum, conv) => sum + (conv.unread ?? 0), 0),
    [conversations]
  );

  return {
    conversations,
    loading,
    isValidating,
    isStale,
    error,
    refresh,
    markAsRead,
    deleteConversation,
    totalUnreadCount,
  };
}
