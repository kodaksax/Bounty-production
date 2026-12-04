import * as Clipboard from 'expo-clipboard';
import { useCallback, useEffect, useRef, useState } from 'react';
import { analyticsService } from '../lib/services/analytics-service';
import { messageService } from '../lib/services/message-service';
import * as supabaseMessaging from '../lib/services/supabase-messaging';
import type { Message } from '../lib/types';
import { newClientMessageId } from '../lib/utils/client-message-id';
import { getCurrentUserId } from '../lib/utils/data-utils';

// Module-level counter so concurrent sendMessage calls always get unique IDs,
// even when Date.now() returns the same millisecond value.
let _tempCounter = 0;

interface UseMessagesResult {
  messages: Message[];
  loading: boolean;
  error: string | null;
  pinnedMessage: Message | null;
  /** `replyTo` is the id of the message being quoted, when this is a reply. */
  sendMessage: (text: string, mediaUrl?: string | null, replyTo?: string | null) => Promise<boolean>;
  retryMessage: (messageId: string) => Promise<void>;
  pinMessage: (messageId: string) => Promise<void>;
  unpinMessage: (messageId: string) => Promise<void>;
  copyMessage: (messageId: string) => Promise<void>;
  reportMessage: (messageId: string) => Promise<void>;
  refresh: () => Promise<void>;
}

export function useMessages(conversationId: string): UseMessagesResult {
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pinnedMessage, setPinnedMessage] = useState<Message | null>(null);
  // Optimistic (temp-*) message id → the id its insert carries.
  const clientIdsRef = useRef(new Map<string, string>());
  const currentUserId = getCurrentUserId();

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  const fetchMessages = useCallback(async () => {
    // Skip Supabase for local/fake conversation IDs (e.g. "conv-*")
    if (!conversationId || !UUID_RE.test(conversationId)) {
      setLoading(false);
      return;
    }
    try {
      setLoading(true);
      setError(null);
      const data = await supabaseMessaging.fetchMessages(conversationId);
      setMessages(data);

      // Find pinned message
      const pinned = data.find(m => m.isPinned);
      setPinnedMessage(pinned || null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load messages');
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
    clientMessageId: string = newClientMessageId()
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
            throw new Error((result as any).error);
          }
          // `messageService.sendMessage` returns an object with `message`
          // but also some call sites may return the Message directly; handle both.
          const sentMessage: Message =
            result && (result as any).message ? (result as any).message : (result as any);
          clientIdsRef.current.delete(tempMessage.id);
          setMessages(prev => prev.map(m => (m.id === tempMessage!.id ? sentMessage : m)));
          return true;
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Failed to send message (local)');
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
      // already have added).
      setMessages(prev =>
        prev
          .filter(m => m.id !== message.id)
          .map(m => (m.id === tempMessage!.id ? message : m))
      );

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
      setError(err instanceof Error ? err.message : 'Failed to send message');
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
    (text: string, mediaUrl?: string | null, replyTo?: string | null) =>
      send(text, mediaUrl, replyTo),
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
      return;
    }
    const clientMessageId = clientIdsRef.current.get(messageId);
    clientIdsRef.current.delete(messageId);
    setMessages(prev => prev.filter(m => m.id !== messageId));
    await send(
      failedMessage.text,
      failedMessage.mediaUrl ?? null,
      failedMessage.replyTo ?? null,
      clientMessageId
    );
  }, [messages, fetchMessages, send]);

  const pinMessage = useCallback(async (messageId: string) => {
    // Pin/unpin is not implemented in Supabase service yet
    // For now, just show error
    setError('Pin message feature not yet implemented');
  }, []);

  const unpinMessage = useCallback(async (messageId: string) => {
    // Pin/unpin is not implemented in Supabase service yet
    // For now, just show error
    setError('Unpin message feature not yet implemented');
  }, []);

  const copyMessage = useCallback(async (messageId: string) => {
    try {
      const message = messages.find(m => m.id === messageId);
      if (message) {
        // Attachment-only messages have no text — copy the media link instead
        // of putting an empty string on the clipboard.
        await Clipboard.setStringAsync(message.text || message.mediaUrl || '');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to copy message');
    }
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

  useEffect(() => {
    let unsubscribe: (() => void) | null = null;

    const init = async () => {
      // Initial fetch
      await fetchMessages();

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
      unsubscribe?.();
    };
  }, [conversationId, currentUserId, fetchMessages]);

  return {
    messages,
    loading,
    error,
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
