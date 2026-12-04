'use client';

import { useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { ErrorState } from '../../../components/ui/error-state';
import { ScreenLoader } from '../../../components/ui/screen-loader';
import { useConversations } from '../../../hooks/useConversations';
import { ErrorBoundary } from '../../../lib/error-boundary';
import { ROUTES } from '../../../lib/routes';
import { reportError } from '../../../lib/services/monitoring';
import { useAppThemeContext } from '../../../lib/themes/AppThemeContext';
import { normalizeError, type AppError } from '../../../lib/utils/app-error';
import { ChatDetailScreen } from '../chat-detail-screen';
import { withReplayMask } from '../../../components/replay-mask';

function conversationNotFound(): AppError {
  return normalizeError(
    { status: 404, message: "It may have been deleted, or you're no longer part of it." },
    { operation: 'conversation.open', workflow: 'messaging', category: 'messaging' }
  );
}

function ConversationRoute() {
  // A throw inside the chat screen (or the hooks it renders) must not unmount
  // the whole app — before this boundary the only one above it was the root
  // boundary in app/_layout.tsx, so a chat crash killed the entire app.
  return (
    <ErrorBoundary boundaryName="chat_detail">
      <ConversationRouteContent />
    </ErrorBoundary>
  );
}

function ConversationRouteContent() {
  const { conversationId } = useLocalSearchParams<{ conversationId: string }>();
  const { conversations, refresh } = useConversations();
  const router = useRouter();
  const { theme } = useAppThemeContext();
  const [conversation, setConversation] = useState(
    () => conversations.find(c => c.id === conversationId) ?? null
  );
  const [loading, setLoading] = useState(!conversation);
  // Why the conversation isn't on screen: the list loaded without it, or the
  // list could not be loaded at all. Each says something different.
  const [loadError, setLoadError] = useState<AppError | null>(null);
  // Bumped by "Try again" to look the conversation up once more.
  const [attempt, setAttempt] = useState(0);

  const triedFetchRef = useRef(false);

  useEffect(() => {
    let mounted = true;
    (async () => {
      try {
        // A conversation created just before navigation is often not in the
        // currently loaded list yet, so refresh the authenticated, participant-
        // scoped conversation list once (matching useConversations) and resolve
        // by ID from that result. Guarded to run once per conversationId.
        if (!conversation && conversationId && !triedFetchRef.current) {
          triedFetchRef.current = true;
          const refreshed = await refresh();
          const fetched = refreshed?.find(c => c.id === conversationId) ?? null;
          if (!mounted) return;
          if (fetched) {
            setConversation(fetched);
          } else if (!refreshed) {
            // refresh() resolves null when the list itself failed to load.
            throw new Error('Conversation list unavailable');
          } else {
            setLoadError(conversationNotFound());
          }
        } else if (!conversation && !conversationId) {
          setLoadError(conversationNotFound());
        }
      } catch (e) {
        if (!mounted) return;
        const appError = normalizeError(e, {
          operation: 'conversation.open',
          workflow: 'messaging',
          kind: 'read',
          category: 'messaging',
          userMessage: "We couldn't load this conversation. Check your connection and try again.",
        });
        reportError(appError, { screen: 'messenger/[conversationId]', recovery: 'retry_offered' });
        setLoadError(appError);
      } finally {
        if (mounted) setLoading(false);
      }
    })();
    return () => {
      mounted = false;
    };
  }, [conversation, conversationId, refresh, attempt]);

  // If the conversations list is updated elsewhere, pick up the matching
  // conversation without triggering another fetch call.
  useEffect(() => {
    if (!conversation && conversationId) {
      const found = conversations.find(c => c.id === conversationId);
      if (found) {
        setConversation(found);
        setLoadError(null);
        setLoading(false);
      }
    }
  }, [conversations, conversationId]);

  const backToMessages = () => {
    if (router.canGoBack?.() === false) router.replace(ROUTES.TABS.MESSENGER as any);
    else router.back();
  };

  if (loading) {
    return <ScreenLoader />;
  }

  if (!conversation) {
    const error = loadError ?? conversationNotFound();
    const notFound = error.category === 'unavailable';
    return (
      <View style={{ flex: 1, justifyContent: 'center', backgroundColor: theme.background }}>
        <ErrorState
          // A conversation created moments ago may not be listed yet, so
          // "not found" can still be worth one more look.
          error={notFound ? { ...error, retryable: true } : error}
          title={notFound ? 'Conversation not found' : 'Unable to load conversation'}
          onRetry={() => {
            triedFetchRef.current = false;
            setLoadError(null);
            setLoading(true);
            setAttempt(n => n + 1);
          }}
          secondaryActionLabel="Back to messages"
          onSecondaryAction={backToMessages}
        />
      </View>
    );
  }

  return <ChatDetailScreen conversation={conversation} onBack={() => router.back()} />;
}

export default withReplayMask(ConversationRoute);
