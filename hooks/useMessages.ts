import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useRef, useState } from 'react';
import { analyticsService } from '../lib/services/analytics-service';
import { messageService } from '../lib/services/message-service';
import { reportError } from '../lib/services/monitoring';
import { privateMediaPath } from '../lib/services/private-media';
import * as supabaseMessaging from '../lib/services/supabase-messaging';
import { showToast } from '../lib/toast';
import { ChatContactBlockedError } from '../lib/utils/chat-contact-rules';
import { NewChatLimitError } from '../lib/utils/chat-new-chat-limit';
import type { Message } from '../lib/types';
import { getAccountStatusCopyByMessage, isRlsViolation } from '../lib/utils/account-status-errors';
import { normalizeError, type AppError } from '../lib/utils/app-error';
import { newClientMessageId } from '../lib/utils/client-message-id';
import { getCurrentUserId } from '../lib/utils/data-utils';
import { useForegroundRefresh } from './useForegroundRefresh';

// Module-level counter so concurrent sendMessage calls always get unique IDs,
// even when Date.now() returns the same millisecond value.
let _tempCounter = 0;

interface UseMessagesResult {
  messages: Message[];
  loading: boolean;
  /** Plain-language problem to show above the thread (dismissible). */
  error: string | null;
  /**
   * The thread could not be loaded and there is nothing to show: render an
   * error with Try again (refresh) instead of an empty conversation.
   */
  loadError: AppError | null;
  dismissError: () => void;
  pinnedMessage: Message | null;
  /** `replyTo` is the id of the message being quoted, when this is a reply. */
  sendMessage: (text: string, mediaUrl?: string | null, replyTo?: string | null) => Promise<boolean>;
  /**
   * Resends a failed message. Resolves to its text when the server refused it
   * under the chat contact rule: the bubble is gone, so the screen puts the
   * text back in the composer to be edited.
   */
  retryMessage: (messageId: string) => Promise<string | null>;
  pinMessage: (messageId: string) => Promise<void>;
  unpinMessage: (messageId: string) => Promise<void>;
  /** True only when something reached the clipboard. */
  copyMessage: (messageId: string) => Promise<boolean>;
  reportMessage: (messageId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

/**
 * The fetched thread plus this device's messages the server doesn't have
 * yet (still sending, or failed and waiting for Try again), so a refresh
 * can't wipe them. One whose insert did land — its client id is among the
 * fetched rows — is dropped: it was sent.
 */
function withUnsentMessages(
  fetched: Message[],
  prev: Message[],
  conversationId: string,
  clientIds: Map<string, string>
): Message[] {
  const fetchedIds = new Set(fetched.map(m => m.id));
  const unsent = prev.filter(
    m =>
      m.conversationId === conversationId &&
      (m.status === 'sending' || m.status === 'failed') &&
      !fetchedIds.has(m.id) &&
      !fetchedIds.has(clientIds.get(m.id) ?? '')
  );
  return unsent.length > 0 ? [...fetched, ...unsent] : fetched;
}

export const CHAT_CLOSED_MESSAGE =
  "Your message wasn't sent. This chat can't receive messages right now.";

/** What to tell the sender when a message didn't go. */
function sendErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : '';
  // The chat contact rule (20261218130000): already written for the user.
  if (err instanceof ChatContactBlockedError) return raw;
  // The daily new-chat limit before a first hire (20261231130000): same.
  if (err instanceof NewChatLimitError) return raw;
  // Suspended/banned copy is already written for the user.
  if (getAccountStatusCopyByMessage(raw)) return raw;
  // The server won't take messages in this chat (the other account is inactive,
  // for one). Resending is refused again, so the copy must not ask for it.
  // It doesn't say why: that is the other person's business.
  if (isRlsViolation(err)) return CHAT_CLOSED_MESSAGE;
  return normalizeError(err, {
    operation: 'message.send',
    workflow: 'messaging',
    kind: 'write',
    // Retries reuse the message's client id (supabase-messaging sendMessage).
    idempotent: true,
    category: 'messaging',
    userMessage: "Your message wasn't sent. Tap Try again under it to resend.",
    unknownOutcomeMessage:
      "We couldn't confirm your message was sent. Tap Try again under it; it won't be sent twice.",
  }).message;
}

type SendFailureReason = 'contact_blocked' | 'new_chat_limit' | 'account_status' | 'chat_closed' | 'other';

function sendFailureReason(err: unknown): SendFailureReason {
  if (err instanceof ChatContactBlockedError) return 'contact_blocked';
  if (err instanceof NewChatLimitError) return 'new_chat_limit';
  if (getAccountStatusCopyByMessage(err instanceof Error ? err.message : '')) return 'account_status';
  if (isRlsViolation(err)) return 'chat_closed';
  return 'other';
}

function trackSendFailed(reason: SendFailureReason, isRetry: boolean) {
  analyticsService
    .trackEvent('message_send_failed', { reason, is_retry: isRetry })
    .catch(() => {
      /* analytics is best-effort */
    });
}

export function useMessages(conversationId: string): UseMessagesResult {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [pinnedMessage, setPinnedMessage] = useState<Message | null>(null);
  // Optimistic (temp-*) message id → the id its insert carries.
  const clientIdsRef = useRef(new Map<string, string>());
  // The conversation the list holds. Refreshing that same conversation (a
  // realtime update, coming back to the app) updates it in place; only the
  // first load of a conversation shows the loading state, which replaces
  // the thread and composer on screen.
  const loadedForRef = useRef<string | null>(null);
  const currentUserId = getCurrentUserId();

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  const fetchMessages = useCallback(async () => {
    // Skip Supabase for local/fake conversation IDs (e.g. "conv-*")
    if (!conversationId || !UUID_RE.test(conversationId)) {
      setLoading(false);
      return;
    }
    const firstLoad = loadedForRef.current !== conversationId;
    try {
      if (firstLoad) setLoading(true);
      const data = await supabaseMessaging.fetchMessages(conversationId, { throwOnError: true });
      loadedForRef.current = conversationId;
      setError(null);
      setLoadError(null);
      setMessages(prev => withUnsentMessages(data, prev, conversationId, clientIdsRef.current));

      // Find pinned message
      const pinned = data.find(m => m.isPinned);
      setPinnedMessage(pinned || null);
    } catch (err) {
      const appError = normalizeError(err, {
        operation: 'messages.load',
        workflow: 'messaging',
        kind: 'read',
        category: 'messaging',
        userMessage: "We couldn't load this chat. Check your connection and try again.",
      });
      if (!firstLoad) {
        // Keep the thread on screen; say it may be out of date.
        reportError({ ...appError, severity: 'warning' }, { screen: 'chat', recovery: 'none' });
        setError("We couldn't refresh this chat. New messages may be missing.");
        return;
      }
      reportError(appError, { screen: 'chat', recovery: 'retry_offered' });
      let cached: Message[] = [];
      try {
        const saved = await supabaseMessaging.getCachedMessages(conversationId);
        if (Array.isArray(saved)) cached = saved;
      } catch {
        // no saved copy
      }
      if (cached.length > 0) {
        loadedForRef.current = conversationId;
        setMessages(prev => withUnsentMessages(cached, prev, conversationId, clientIdsRef.current));
        setPinnedMessage(cached.find(m => m.isPinned) || null);
        setError("Showing saved messages. We couldn't refresh this chat.");
      } else {
        // Nothing to show: an error with Try again, never an empty chat.
        setMessages(prev =>
          prev.filter(
            m => m.conversationId === conversationId && (m.status === 'sending' || m.status === 'failed')
          )
        );
        setError(null);
        setLoadError(appError);
      }
    } finally {
      setLoading(false);
    }
  }, [conversationId]);

  // All of the action functions below are wrapped in useCallback so consumers
  // (chat-detail-screen, full-chat-detail-screen) get stable references. Those
  // screens pass these down as props to memoized FlatList row components
  // (MessageBubble); an unstable function here silently busts that memo on
  // every render, forcing every visible message bubble to re-render (e.g. on
  // every keystroke in the composer).
  const send = useCallback(async (
    text: string,
    mediaUrl?: string | null,
    replyTo?: string | null,
    clientMessageId: string = newClientMessageId(),
    isRetry = false
  ) => {
    let tempMessage: Message | undefined;
    try {
      setError(null);

      // Optimistic update - add message immediately
      tempMessage = {
        id: `temp-${Date.now()}-${++_tempCounter}`,
        conversationId,
        senderId: currentUserId,
        text,
        mediaUrl: mediaUrl ?? undefined,
        replyTo: replyTo ?? undefined,
        createdAt: new Date().toISOString(),
        status: 'sending',
      };
      // Kept until the server confirms, so "Try again" on a failed bubble
      // resends with the same id and can't store the message twice.
      clientIdsRef.current.set(tempMessage.id, clientMessageId);

      setMessages(prev => [...prev, tempMessage!]);

      // If this is a local/fallback conversation ID (e.g. "conv-..."),
      // avoid calling Supabase (which expects a UUID) and use the
      // local `messageService` instead to persist the message locally.
      if (!UUID_RE.test(conversationId)) {
        // The service's own reason for refusing it (empty, too long): already
        // written for the user.
        let rejection: string | null = null;
        try {
          const result = await messageService.sendMessage(
            conversationId,
            text,
            currentUserId,
            undefined,
            mediaUrl,
            replyTo
          );
          // A rejected send comes back as `{ message: {}, error }` rather than
          // throwing; without this check the temp message was replaced by an
          // empty object and vanished from the thread with no explanation.
          if (result && (result as any).error) {
            rejection = String((result as any).error);
            throw new Error(rejection);
          }
          // `messageService.sendMessage` returns an object with `message`
          // but also some call sites may return the Message directly; handle both.
          const sentMessage: Message =
            result && (result as any).message ? (result as any).message : (result as any);
          clientIdsRef.current.delete(tempMessage.id);
          setMessages(prev => prev.map(m => (m.id === tempMessage!.id ? sentMessage : m)));
          return true;
        } catch (err) {
          trackSendFailed(sendFailureReason(err), isRetry);
          setError(rejection ?? sendErrorMessage(err));
          // Keep the message in the list marked as failed (instead of removing
          // it) so the user's typed text isn't lost and MessageBubble's retry
          // affordance (which only renders when status === 'failed') appears.
          if (tempMessage) {
            const tempId = tempMessage.id;
            setMessages(prev =>
              prev.map(m => (m.id === tempId ? { ...m, status: 'failed' } : m))
            );
          }
          return false;
        }
      }

      // Send to Supabase for canonical conversations (UUIDs)
      const message = await supabaseMessaging.sendMessage(
        conversationId,
        text,
        currentUserId,
        mediaUrl ?? null,
        replyTo ?? null,
        { clientMessageId }
      );
      clientIdsRef.current.delete(tempMessage.id);

      // Replace temp message with real one (dropping a copy a refetch may
      // already have added). A refetch that already brought the stored row
      // in removed the temp copy itself (withUnsentMessages).
      const tempId = tempMessage.id;
      setMessages(prev => {
        if (prev.some(m => m.id === tempId)) {
          return prev.filter(m => m.id !== message.id).map(m => (m.id === tempId ? message : m));
        }
        return prev.some(m => m.id === message.id) ? prev : [...prev, message];
      });

      // This call bypasses lib/services/message-service.ts (the only other
      // place `message_sent` was emitted), so without this the vast majority
      // of real sends — every canonical/UUID conversation, which is what both
      // chat screens use — went untracked. Confirmed live: 11 message_sent
      // events against 260+ rows in the messages table over 60 days.
      analyticsService
        .trackEvent('message_sent', {
          conversationId,
          messageLength: text.length,
        })
        .catch(() => {
          /* analytics is best-effort */
        });
      return true;
    } catch (err) {
      const reason = sendFailureReason(err);
      trackSendFailed(reason, isRetry);
      setError(sendErrorMessage(err));
      if (tempMessage && (reason === 'contact_blocked' || reason === 'new_chat_limit')) {
        // Resending now is refused again, so no "Try again": the bubble goes
        // and the caller puts the text back in the composer.
        const tempId = tempMessage.id;
        clientIdsRef.current.delete(tempId);
        setMessages(prev => prev.filter(m => m.id !== tempId));
        return 'contact_blocked';
      }
      // Mark the specific temp message as failed rather than deleting it, so
      // the user's typed text is preserved and the retry button can appear.
      if (tempMessage) {
        const tempId = tempMessage.id;
        setMessages(prev =>
          prev.map(m => (m.id === tempId ? { ...m, status: 'failed' } : m))
        );
      }
      return false;
    }
  }, [conversationId, currentUserId]);

  const sendMessage = useCallback(
    async (text: string, mediaUrl?: string | null, replyTo?: string | null) =>
      (await send(text, mediaUrl, replyTo)) === true,
    [send]
  );

  const retryMessage = useCallback(async (messageId: string) => {
    // Actually resend the failed message's original content, rather than
    // merely refetching (which cannot recover text that never reached the
    // server). Falls back to a plain refetch if the message isn't a known
    // failed local entry (e.g. already gone from state).
    const failedMessage = messages.find(m => m.id === messageId);
    if (!failedMessage || failedMessage.status !== 'failed') {
      try {
        await fetchMessages();
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to retry message');
      }
      return null;
    }
    const clientMessageId = clientIdsRef.current.get(messageId);
    clientIdsRef.current.delete(messageId);
    setMessages(prev => prev.filter(m => m.id !== messageId));
    const outcome = await send(
      failedMessage.text,
      failedMessage.mediaUrl ?? null,
      failedMessage.replyTo ?? null,
      clientMessageId,
      true
    );
    return outcome === 'contact_blocked' ? failedMessage.text : null;
  }, [messages, fetchMessages, send]);

  // Pinning has no server support yet. Saying so is not an error, and must
  // not take over the chat's error banner.
  const pinMessage = useCallback(async (_messageId: string) => {
    showToast({ message: "Pinning messages isn't available yet.", tone: 'info' });
  }, []);

  const unpinMessage = useCallback(async (_messageId: string) => {
    showToast({ message: "Unpinning messages isn't available yet.", tone: 'info' });
  }, []);

  const copyMessage = useCallback(async (messageId: string) => {
    try {
      const message = messages.find(m => m.id === messageId);
      if (message) {
        // Attachment-only messages have no text — copy the media link instead
        // of putting an empty string on the clipboard. Not a private file's
        // link: that opens for whoever it is pasted to, until it runs out.
        if (!message.text && privateMediaPath(message.mediaUrl)) {
          showToast({ message: "Photos and files can't be copied. Open it to save it.", tone: 'info' });
          return false;
        }
        await Clipboard.setStringAsync(message.text || message.mediaUrl || '');
        return true;
      }
    } catch {
      setError("Couldn't copy that message. Try again.");
    }
    return false;
  }, [messages]);

  const reportMessage = useCallback(async (messageId: string) => {
    try {
      // Report functionality would need backend implementation
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to report message');
    }
  }, []);

  const refresh = useCallback(async () => {
    await fetchMessages();
  }, [fetchMessages]);

  const dismissError = useCallback(() => setError(null), []);

  // Realtime doesn't replay what arrived while the app was in the
  // background; catch up when it comes back (in place, no spinner).
  useForegroundRefresh(() => {
    void fetchMessages();
  });

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;
    let cancelled = false;

    const init = async () => {
      // Initial fetch
      await fetchMessages();
      // Left before the first load finished: subscribing now would leave a
      // listener behind that nothing removes.
      if (cancelled) return;
      // Subscribe to Realtime updates. The returned function is scoped to
      // this listener alone — it won't tear down the shared channel out from
      // under another mounted screen subscribed to the same conversation.
      unsubscribe = supabaseMessaging.subscribeToMessages(conversationId, newMessage => {
        if (newMessage) {
          // Add new message if it's not from current user (avoid duplicates from optimistic updates)
          if (newMessage.senderId !== currentUserId) {
            setMessages(prev => {
              // Check if message already exists
              if (prev.some(m => m.id === newMessage.id)) {
                return prev;
              }
              return [...prev, newMessage];
            });
          }
        } else {
          // Refetch on update
          fetchMessages();
        }
      });
    };

    init();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [conversationId, currentUserId, fetchMessages]);

  return {
    messages,
    loading,
    error,
    loadError,
    dismissError,
    pinnedMessage,
    sendMessage,
    retryMessage,
    pinMessage,
    unpinMessage,
    copyMessage,
    reportMessage,
    refresh,
  };
}
