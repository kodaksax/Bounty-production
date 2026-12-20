/**
 * Marks a chat read while it is on screen (#1193).
 *
 * The chat does it itself, so it happens however the chat was opened: the
 * Messages list, a push, the bell, or a job's own thread. Before, only the
 * list and the merged thread did, once, as they opened. A chat opened from a
 * notification stayed unread after it was read and answered, and so did any
 * message that arrived while the chat was open.
 *
 * It only counts as reading when the person could have seen it: the screen is
 * the focused one and the app is in front. The database takes it from there —
 * it stamps the time and clears the chat's notices from the bell
 * (20261216180000_reading_a_chat_clears_it.sql). On the phone, the chat's
 * pushes are taken out of the notification list, and a message in a chat on
 * screen shows no banner over it (lib/messaging/open-chats.ts).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { dismissChatPushes, showChats } from '../lib/messaging/open-chats';
import { markAsRead } from '../lib/services/supabase-messaging';
import type { Message } from '../lib/types';
import { safeCleanup } from '../lib/utils/lifecycle';
import { useIsScreenFocused } from './useRouteFocus';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ReadableMessage = Pick<Message, 'id' | 'senderId'> & { conversationId?: string };

/**
 * The newest message from someone else in each chat, oldest first in. A merged
 * thread holds several chats; only the ones with something to read are marked.
 */
export function newestFromOthers(
  messages: readonly ReadableMessage[],
  userId: string,
  conversationId: string
): Record<string, string> {
  const newest: Record<string, string> = {};
  for (const message of messages) {
    if (message.senderId === userId) continue;
    const chat = message.conversationId || conversationId;
    if (UUID_RE.test(chat)) newest[chat] = message.id;
  }
  return newest;
}

function useAppInFront(): boolean {
  const [inFront, setInFront] = useState(() => (AppState?.currentState ?? 'active') === 'active');
  useEffect(() => {
    const subscription = AppState?.addEventListener?.('change', (next: AppStateStatus) => setInFront(next === 'active'));
    return () => safeCleanup(subscription);
  }, []);
  return inFront;
}

export function useMarkChatRead({
  conversationId,
  messages,
  userId,
}: {
  /** The chat on screen; a message that names its own chat counts for that one. */
  conversationId: string;
  messages: readonly ReadableMessage[];
  userId: string | null;
}): void {
  const focused = useIsScreenFocused();
  const inFront = useAppInFront();
  const newest = useMemo(
    () => (userId ? newestFromOthers(messages, userId, conversationId) : {}),
    [messages, userId, conversationId]
  );
  const chats = useMemo(
    () => [...new Set([conversationId, ...messages.map(m => m.conversationId ?? conversationId)])].sort().join(','),
    [messages, conversationId]
  );

  useEffect(() => {
    if (focused && inFront) return showChats(chats.split(','));
  }, [chats, focused, inFront]);

  // chat → the newest message already marked, so re-renders write nothing.
  const marked = useRef<Record<string, string>>({});

  useEffect(() => {
    if (!userId || !focused || !inFront) return;
    for (const [chat, messageId] of Object.entries(newest)) {
      if (marked.current[chat] === messageId) continue;
      marked.current[chat] = messageId;
      void dismissChatPushes(chat);
      markAsRead(chat, userId).catch(() => {
        // Not saved: the next message, or coming back, tries again.
        if (marked.current[chat] === messageId) delete marked.current[chat];
      });
    }
  }, [newest, userId, focused, inFront]);
}
