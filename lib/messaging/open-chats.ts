/**
 * Which chats are on screen right now, and the pushes that announced them.
 *
 * A message in the chat someone is reading needs no banner over that chat, and
 * once a chat has been read its pushes have nothing left to say. Both are kept
 * here, apart from the notification service, so a chat screen doesn't load it.
 */

const onScreen = new Map<symbol, readonly string[]>();

/** Say these chats are on screen. Call the returned function when they aren't. */
export function showChats(conversationIds: readonly string[]): () => void {
  const key = Symbol('chat');
  onScreen.set(key, conversationIds);
  return () => {
    onScreen.delete(key);
  };
}

type PushData = Record<string, unknown> | null | undefined;

/** The chat a "Message from ..." push is about; null for every other push. */
function chatOf(data: PushData): string | null {
  if (data?.type !== 'message') return null;
  const id = data.conversationId ?? data.conversation_id;
  return typeof id === 'string' && id ? id : null;
}

/** True when a push is about a message in a chat the person is looking at. */
export function isForOpenChat(data: PushData): boolean {
  const chat = chatOf(data);
  if (!chat) return false;
  for (const ids of onScreen.values()) if (ids.includes(chat)) return true;
  return false;
}

/** Removes a chat's pushes from the phone's notification list. Best effort. */
export async function dismissChatPushes(conversationId: string): Promise<void> {
  try {
    // Loaded here, not at the top: the native module is absent on the web.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Notifications = require('expo-notifications');
    const shown: { request: { identifier: string; content: { data?: PushData } } }[] =
      (await Notifications.getPresentedNotificationsAsync?.()) ?? [];
    await Promise.all(
      shown
        .filter(push => chatOf(push.request.content.data) === conversationId)
        .map(push => Notifications.dismissNotificationAsync(push.request.identifier))
    );
  } catch {
    // Leaving one in the list costs nothing.
  }
}
