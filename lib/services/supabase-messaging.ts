/**
 * supabase-messaging.ts - Supabase Realtime messaging service
 *
 * Provides Supabase-backed messaging with Realtime subscriptions,
 * local caching via AsyncStorage for offline/fast boot, and
 * support for 1:1 conversations with soft delete.
 *
 * Key features:
 * - Realtime message and conversation updates via Supabase subscriptions
 * - Local message cache (AsyncStorage) for fast boot and offline support
 * - Soft delete for conversations (conversation_participants.deleted_at)
 * - Profile avatar integration (Profilepictures bucket)
 * - Optimistic updates for better UX
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '../supabase';
import { ChatContactBlockedError, isChatContactRefusal, kindsFromRefusal } from '../utils/chat-contact-rules';
import { NewChatLimitError, isNewChatLimitRefusal, limitFromRefusal } from '../utils/chat-new-chat-limit';
import type { Conversation, Message } from '../types';
import { getAccountStatusErrorMessage } from '../utils/account-status-errors';
import { uniqueRealtimeTopic } from '../utils/realtime-topic';
import { EventEmitter } from '../utils/event-emitter';
import { mediaPreviewLabel } from '../utils/message-media';
import { newClientMessageId } from '../utils/client-message-id';
import { logClientError } from './monitoring';
import { realtimeStatusHandler } from './realtime-health';

// Storage keys for local cache. Conversation list cache is scoped per user so
// that when accounts are switched (without a cold app restart) the previous
// user's conversations cannot be served to the new user. See: "Staging inbox
// dataleak" issue.
const CONVERSATIONS_CACHE_PREFIX = '@bountyexpo:conversations_cache_';
const MESSAGES_CACHE_PREFIX = '@bountyexpo:messages_';

// Legacy, non-user-scoped cache keys from before the per-user fix. We delete
// these on first use so stale entries from another account cannot be read by
// any code path and don't sit in AsyncStorage indefinitely (this layer has no
// TTL/expiry of its own). Cleanup is best-effort and runs at most once per
// process.
const LEGACY_CONVERSATIONS_CACHE_KEY = '@bountyexpo:conversations_cache';
const LEGACY_CACHED_DATA_CONVERSATIONS_KEY = 'cache_v1_conversations_list';
let legacyCacheCleanupPromise: Promise<void> | null = null;

function cleanupLegacyConversationCaches(): Promise<void> {
  if (!legacyCacheCleanupPromise) {
    legacyCacheCleanupPromise = (async () => {
      try {
        await AsyncStorage.multiRemove([
          LEGACY_CONVERSATIONS_CACHE_KEY,
          LEGACY_CACHED_DATA_CONVERSATIONS_KEY,
        ]);
      } catch {
        // Best-effort; never block caching on cleanup.
      }
    })();
  }
  return legacyCacheCleanupPromise;
}

// EventEmitter for real-time updates to UI
const emitter = new EventEmitter();
emitter.setMaxListeners(50); // Increase limit for multiple subscriptions

/**
 * A shared realtime channel plus every caller's onUpdate callback. Reference-
 * counted (via listeners.size) so that e.g. two mounted screens subscribed to
 * the same conversation/messages channel don't have one's unmount tear down
 * the channel — and lose events — for the other still-mounted caller.
 */
interface SubscriptionEntry {
  channel: RealtimeChannel;
  listeners: Set<(...args: any[]) => void>;
}

// Active Realtime subscriptions, reference-counted so that e.g. two mounted
// screens subscribed to the same conversation/messages channel don't have
// one's unmount tear down the channel out from under the other.
const subscriptions: Map<string, SubscriptionEntry> = new Map();

/**
 * Cache conversations locally for fast boot. Scoped per-user to prevent
 * cross-account inbox leaks.
 */
async function cacheConversations(userId: string, conversations: Conversation[]): Promise<void> {
  if (!userId) return;
  // Fire-and-forget; ensures legacy non-user-scoped keys are eventually purged.
  void cleanupLegacyConversationCaches();
  try {
    await AsyncStorage.setItem(
      `${CONVERSATIONS_CACHE_PREFIX}${userId}`,
      JSON.stringify(conversations)
    );
  } catch (error) {
    console.error('Error caching conversations:', error);
  }
}

/**
 * Load conversations from local cache for a given user. Returns an empty list
 * when no userId is provided so we never accidentally serve another user's
 * cached conversations.
 */
async function loadCachedConversations(userId: string): Promise<Conversation[]> {
  // Defensive: never read from a non-user-scoped key. Without a userId we
  // cannot safely resolve "this user's" cached conversations and returning
  // anything else would risk surfacing another account's inbox.
  if (!userId) return [];
  try {
    const json = await AsyncStorage.getItem(`${CONVERSATIONS_CACHE_PREFIX}${userId}`);
    return json ? JSON.parse(json) : [];
  } catch (error) {
    console.error('Error loading cached conversations:', error);
    return [];
  }
}

/**
 * Cache messages for a conversation locally
 */
async function cacheMessages(conversationId: string, messages: Message[]): Promise<void> {
  try {
    await AsyncStorage.setItem(
      `${MESSAGES_CACHE_PREFIX}${conversationId}`,
      JSON.stringify(messages)
    );
  } catch (error) {
    console.error('Error caching messages:', error);
  }
}

/**
 * Load messages from local cache for a conversation
 */
async function loadCachedMessages(conversationId: string): Promise<Message[]> {
  try {
    const json = await AsyncStorage.getItem(`${MESSAGES_CACHE_PREFIX}${conversationId}`);
    return json ? JSON.parse(json) : [];
  } catch (error) {
    console.error('Error loading cached messages:', error);
    return [];
  }
}

/**
 * A profile's avatar as an image URL. Photos uploaded today are stored as the
 * full public URL (lib/services/avatar-service.ts), which is returned as is;
 * only a bare path is resolved against the Profilepictures bucket. Wrapping a
 * full URL built `.../Profilepictures/https://...`, which storage answers with
 * a 400, so people with a photo showed as initials in the chat list.
 */
export function getProfileAvatarUrl(avatarPath?: string | null): string | undefined {
  const value = avatarPath?.trim();
  if (!value) return undefined;
  if (/^https?:\/\//i.test(value)) return value;

  const { data } = supabase.storage.from('Profilepictures').getPublicUrl(value);

  return data?.publicUrl;
}

/**
 * Generate initials from username or full name for avatar fallback
 */
export function generateInitials(username?: string, fullName?: string): string {
  if (fullName) {
    const parts = fullName.trim().split(' ');
    if (parts.length >= 2) {
      return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
    }
    return fullName.substring(0, 2).toUpperCase();
  }

  if (username) {
    return username.substring(0, 2).toUpperCase();
  }

  return '??';
}

/**
 * Fetch conversations for a user from Supabase
 * Optimized to eliminate N+1 queries by batching all data fetches
 */
type LastMessageSummary = { text: string | null; media_url: string | null };
type ConversationSummaries = {
  lastMessageMap: Map<string, LastMessageSummary>;
  unreadCountMap: Map<string, number>;
  /** When each side last sent a message themselves; absent on the fallback path. */
  personMessageMap?: Map<string, { mine: string | null; other: string | null }>;
};

/**
 * One RPC for the last message and unread count of every conversation the
 * caller is in. Returns null when the RPC is unavailable (e.g. the migration
 * has not been applied to this environment yet) so the caller can fall back.
 */
async function fetchConversationSummaries(): Promise<ConversationSummaries | null> {
  const { data, error } = await supabase.rpc('get_conversation_summaries');
  if (error) {
    const isNotFound =
      error.code === 'PGRST202' || (error.message || '').includes('Could not find the function');
    if (!isNotFound) throw error;
    console.warn('get_conversation_summaries unavailable, falling back:', error.message);
    return null;
  }

  if (!data) {
    return null;
  }

  const lastMessageMap = new Map<string, LastMessageSummary>();
  const unreadCountMap = new Map<string, number>();
  const personMessageMap = new Map<string, { mine: string | null; other: string | null }>();
  for (const row of data as any[]) {
    if (row.last_message_at) {
      lastMessageMap.set(row.conversation_id, {
        text: row.last_message_text,
        media_url: row.last_message_media_url,
      });
    }
    unreadCountMap.set(row.conversation_id, Number(row.unread_count) || 0);
    // Only when this function version returns them (migration
    // 20261125180000); an older one leaves them unknown, not null.
    if ('my_last_message_at' in row || 'other_last_message_at' in row) {
      personMessageMap.set(row.conversation_id, {
        mine: row.my_last_message_at ?? null,
        other: row.other_last_message_at ?? null,
      });
    }
  }
  return { lastMessageMap, unreadCountMap, personMessageMap };
}

/**
 * What each conversation is about, in one read (#1201). Best effort: without
 * them the list still shows who wrote and what they said.
 */
async function fetchJobTitles(bountyIds: (string | null | undefined)[]): Promise<Map<string, string>> {
  const titles = new Map<string, string>();
  const ids = Array.from(new Set(bountyIds.filter((id): id is string => !!id)));
  if (ids.length === 0) return titles;
  try {
    const { data, error } = await supabase.from('bounties').select('id, title').in('id', ids);
    if (error) throw error;
    for (const row of (data ?? []) as { id: string; title: string | null }[]) {
      if (row.title?.trim()) titles.set(String(row.id), row.title.trim());
    }
  } catch (error) {
    console.warn('Could not load job titles for conversations:', error);
  }
  return titles;
}

/** Pre-migration path: two requests per conversation. */
async function fetchConversationSummariesPerConversation(
  conversations: { id: string }[],
  participants: { conversation_id: string; last_read_at: string | null }[],
  userId: string
): Promise<ConversationSummaries> {
  const lastMessagesResults = await Promise.all(
    conversations.map(conv =>
      supabase
        .from('messages')
        .select('conversation_id, text, created_at, media_url')
        .eq('conversation_id', conv.id)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()
    )
  );
  const lastMessageMap = new Map<string, LastMessageSummary>(
    lastMessagesResults
      .filter(result => result.data)
      .map(result => [
        result.data!.conversation_id,
        { text: result.data!.text, media_url: result.data!.media_url },
      ])
  );

  const unreadCountsResults = await Promise.all(
    conversations.map(async conv => {
      const lastReadAt = participants.find(p => p.conversation_id === conv.id)?.last_read_at;
      if (!lastReadAt) return { conversationId: conv.id, count: 0 };

      const { count } = await supabase
        .from('messages')
        .select('id', { count: 'exact', head: true })
        .eq('conversation_id', conv.id)
        .gt('created_at', lastReadAt)
        .neq('sender_id', userId);

      return { conversationId: conv.id, count: count || 0 };
    })
  );
  const unreadCountMap = new Map(unreadCountsResults.map(r => [r.conversationId, r.count]));

  return { lastMessageMap, unreadCountMap };
}

/**
 * The user's conversations. A failed read returns the cached list, unless
 * `throwOnError` is set: then it throws, for a caller that must tell "no
 * messages" from "couldn't read them" (hooks/useJobWorkspaceData).
 */
export async function fetchConversations(
  userId: string,
  options: { throwOnError?: boolean } = {}
): Promise<Conversation[]> {
  if (!userId || userId.trim() === '') return [];

  try {
    // Query conversations where user is a participant and hasn't soft-deleted
    const { data: participants, error: participantsError } = await supabase
      .from('conversation_participants')
      .select('conversation_id, last_read_at')
      .eq('user_id', userId)
      .is('deleted_at', null);

    if (participantsError) throw participantsError;
    if (!participants || participants.length === 0) return [];

    const conversationIds = participants.map(p => p.conversation_id);

    // Fetch conversation details
    const { data: conversations, error: conversationsError } = await supabase
      .from('conversations')
      .select('id, is_group, bounty_id, created_at, updated_at')
      .in('id', conversationIds)
      .order('updated_at', { ascending: false });

    if (conversationsError) throw conversationsError;
    if (!conversations) return [];

    // OPTIMIZATION: Batch fetch all participants for all conversations in one query
    const { data: allConversationParticipants, error: participantsBatchError } = await supabase
      .from('conversation_participants')
      .select('conversation_id, user_id')
      .in('conversation_id', conversationIds)
      .is('deleted_at', null);

    if (participantsBatchError) throw participantsBatchError;

    // Group participants by conversation ID
    const participantsByConversation = new Map<string, string[]>();
    allConversationParticipants?.forEach(p => {
      const existing = participantsByConversation.get(p.conversation_id) || [];
      existing.push(p.user_id);
      participantsByConversation.set(p.conversation_id, existing);
    });

    // OPTIMIZATION: Collect all other user IDs and batch fetch profiles
    const otherUserIds = new Set<string>();
    conversations.forEach(conv => {
      if (!conv.is_group) {
        const participantIds = participantsByConversation.get(conv.id) || [];
        const otherUserId = participantIds.find(id => id !== userId);
        if (otherUserId) {
          otherUserIds.add(otherUserId);
        }
      }
    });

    // Guard against empty otherUserIds to avoid generating an invalid `IN ()` clause
    let profiles:
      | {
          id: string;
          username?: string | null;
          display_name?: string | null;
          avatar?: string | null;
        }[]
      | null = null;

    if (otherUserIds.size > 0) {
      // Schema note: `profiles.full_name` was renamed to `profiles.display_name`
      // in a Supabase migration, and messaging now reads `display_name`
      // intentionally to match the canonical profile schema. If you are working
      // against an older local/staging database, make sure that migration has
      // been applied before debugging missing names here; pre-migration rows may
      // still have data in `full_name` only until the schema/data migration is run.
      // Reads `public_profiles`, NOT `profiles`. These are always OTHER users'
      // rows, and the base table's SELECT RLS is self-only (`auth.uid() = id`),
      // so querying it here returned zero rows and every conversation fell
      // through to the 'Unknown' display-name default. `public_profiles` is the
      // curated safe-columns view intended for exactly this cross-user read.
      // See docs/withdrawals/08-profiles-rls-migration-strategy.md.
      const { data, error: profilesError } = await supabase
        .from('public_profiles')
        .select('id, username, display_name, avatar')
        .in('id', Array.from(otherUserIds));

      if (profilesError) throw profilesError;
      profiles = data ?? [];
    } else {
      profiles = [];
    }

    // Create a map for quick profile lookups
    const profileMap = new Map(profiles?.map(p => [p.id, p]) || []);

    // Started here and read below, so the list doesn't wait for one more request.
    const jobTitlesRead = fetchJobTitles(conversations.map(conv => conv.bounty_id));

    // Last message + unread count for every conversation in one round trip
    // (get_conversation_summaries, migration 20260916120000). The per
    // conversation queries below are the pre-migration path and stay as a
    // fallback only; they cost two requests per conversation.
    // The fallback leaves personMessageMap undefined: when each side last
    // spoke stays unknown there, and isn't rebuilt from other reads.
    const { lastMessageMap, unreadCountMap, personMessageMap } =
      (await fetchConversationSummaries()) ??
      (await fetchConversationSummariesPerConversation(conversations, participants, userId));
    const jobTitles = await jobTitlesRead;

    // Now build enriched conversations using the batched data
    const enrichedConversations: Conversation[] = conversations.map(conv => {
      const participantIds = participantsByConversation.get(conv.id) || [];

      // For 1:1 chats, get the other user's profile
      let name = 'Unknown';
      let avatar: string | undefined;

      if (!conv.is_group && participantIds.length === 2) {
        const otherUserId = participantIds.find(id => id !== userId);
        if (otherUserId) {
          const profile = profileMap.get(otherUserId);
          if (profile) {
            name = profile.username || profile.display_name || 'Unknown';
            avatar = getProfileAvatarUrl(profile.avatar);
          }
        }
      } else if (conv.is_group) {
        name = 'Group Chat';
      }

      const lastMsg = lastMessageMap.get(conv.id);
      const unreadCount = unreadCountMap.get(conv.id) || 0;

      return {
        id: conv.id,
        bountyId: conv.bounty_id,
        jobTitle: jobTitles.get(String(conv.bounty_id)) ?? null,
        isGroup: conv.is_group,
        name,
        avatar,
        // Attachment-only messages have empty text; show a media label so the
        // conversation row isn't blank.
        lastMessage: lastMsg
          ? lastMsg.text?.trim() || (lastMsg.media_url ? mediaPreviewLabel(lastMsg.media_url) : '')
          : undefined,
        updatedAt: conv.updated_at,
        participantIds,
        unread: unreadCount,
        ...(personMessageMap?.has(conv.id)
          ? {
              myLastMessageAt: personMessageMap.get(conv.id)!.mine,
              otherLastMessageAt: personMessageMap.get(conv.id)!.other,
            }
          : {}),
      };
    });

    // Cache the conversations (scoped per user)
    await cacheConversations(userId, enrichedConversations);

    return enrichedConversations;
  } catch (error) {
    console.error('Error fetching conversations:', error);
    if (options.throwOnError) throw error;
    // Return cached data on error (only this user's cache)
    return await loadCachedConversations(userId);
  }
}

/**
 * Fetch messages for a conversation from Supabase
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Map a `messages` row to the app's Message shape. */
function messageFromRow(msg: any): Message {
  return {
    id: msg.id,
    conversationId: msg.conversation_id,
    senderId: msg.sender_id,
    text: msg.text,
    createdAt: msg.created_at,
    status: 'sent',
    // Older rows (and some environments) store the attachment under
    // `attachment_url` instead of `media_url`.
    mediaUrl: msg.media_url ?? msg.attachment_url ?? undefined,
    replyTo: msg.reply_to,
    isPinned: msg.is_pinned,
    messageType: msg.message_type ?? null,
  };
}

/**
 * A conversation's messages. A failed read returns the cached copy, unless
 * `throwOnError` is set: then it throws, for a caller that must tell "no
 * messages yet" from "couldn't read them" (hooks/useMessages, which falls
 * back to getCachedMessages itself and says the copy may be out of date).
 */
export async function fetchMessages(
  conversationId: string,
  options: { throwOnError?: boolean } = {}
): Promise<Message[]> {
  // Guard: local/fake conv IDs (e.g. "conv-*") are not valid Supabase UUIDs
  if (!conversationId || !UUID_RE.test(conversationId)) {
    return [];
  }
  try {
    const { data: messages, error } = await supabase
      .from('messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    const formattedMessages: Message[] = (messages || []).map(messageFromRow);

    // Cache the messages
    await cacheMessages(conversationId, formattedMessages);

    return formattedMessages;
  } catch (error) {
    console.error('Error fetching messages:', error);
    if (options.throwOnError) throw error;
    // Return cached data on error
    return await loadCachedMessages(conversationId);
  }
}

/** The copy of a conversation's messages saved by the last successful read. */
export async function getCachedMessages(conversationId: string): Promise<Message[]> {
  return loadCachedMessages(conversationId);
}

/**
 * Fetch the messages of several conversations in one round trip, oldest
 * first across all of them.
 *
 * The merged 1:1 thread spans every conversation two users share -- one per
 * bounty, up to a few dozen -- and fetching each separately made opening a
 * DM wait on that many parallel requests (and cache writes) before the first
 * message could render.
 */
export async function fetchMessagesForConversations(conversationIds: string[]): Promise<Message[]> {
  const ids = conversationIds.filter(id => UUID_RE.test(id));
  if (ids.length === 0) return [];

  const { data: messages, error } = await supabase
    .from('messages')
    .select('*')
    .in('conversation_id', ids)
    .order('created_at', { ascending: true });

  if (error) throw error;

  return (messages || []).map(messageFromRow);
}

/**
 * A send whose earlier attempt already created the row: the insert hit the
 * primary key with the id this client chose. Reads that row back (RLS lets a
 * participant read their own conversation's messages) so the retry resolves
 * to the message that was actually stored. Null when it isn't that case.
 */
async function findAlreadySentMessage(
  error: unknown,
  clientMessageId: string,
  senderId: string
): Promise<any | null> {
  const code = String((error as { code?: unknown } | null)?.code ?? '');
  if (code !== '23505') return null;
  const { data, error: readError } = await supabase
    .from('messages')
    .select('*')
    .eq('id', clientMessageId)
    .maybeSingle();
  if (readError || !data || data.sender_id !== senderId) return null;
  return data;
}

/**
 * Send a message in a conversation.
 *
 * Every insert carries a client-chosen id (`options.clientMessageId`, or a
 * new one). Pass the same id when retrying a send whose outcome is unknown:
 * if the first attempt reached the server, the retry returns that stored
 * message instead of inserting a duplicate.
 */
export async function sendMessage(
  conversationId: string,
  text: string,
  senderId: string,
  mediaUrl?: string | null,
  replyTo?: string | null,
  options: { clientMessageId?: string } = {}
): Promise<Message> {
  const clientMessageId = options.clientMessageId ?? newClientMessageId();
  try {
    // First, try the canonical column name 'text'
    // Include media_url when provided. Try several candidate field names for text and media.
    // `reply_to` links a quoted reply to the message it answers (see
    // 20251002_messaging_schema.sql); it is nullable, so only set it when given.
    const base = {
      id: clientMessageId,
      conversation_id: conversationId,
      sender_id: senderId,
      ...(replyTo ? { reply_to: replyTo } : {}),
    };
    let attemptFields: Record<string, any>[] = [
      { ...base, text, media_url: mediaUrl ?? null },
      { ...base, text, media: mediaUrl ?? null },
      // fallback alternatives for text column naming
      { ...base, body: text, media_url: mediaUrl ?? null },
      { ...base, message: text, media_url: mediaUrl ?? null },
      { ...base, content: text, media_url: mediaUrl ?? null },
    ];

    let inserted: any = null;
    let lastError: any = null;

    for (const fields of attemptFields) {
      try {
        const { data, error } = await supabase.from('messages').insert(fields).select().single();

        if (error) throw error;
        inserted = data;
        break;
      } catch (err) {
        lastError = err;
        const alreadySent = await findAlreadySentMessage(err, clientMessageId, senderId).catch(
          () => null
        );
        if (alreadySent) {
          inserted = alreadySent;
          break;
        }
        // If error indicates missing column for the attempted field, continue to next
        const msg = String((err && (err as any).message) || err);
        if (
          msg.includes("Could not find the 'text' column") ||
          (msg.includes('column') && msg.includes('does not exist'))
        ) {
          // try next candidate
          continue;
        }
        // For other errors, break and rethrow after logging
        break;
      }
    }

    if (!inserted && isChatContactRefusal(lastError)) {
      // The chat contact rule (20261218130000), not a failure: say why, and
      // let the composer keep the draft.
      throw new ChatContactBlockedError(kindsFromRefusal(lastError));
    }

    if (!inserted && isNewChatLimitRefusal(lastError)) {
      // The daily new-chat limit before a first hire (20261231130000), not a
      // failure: say why, and let the composer keep the draft.
      throw new NewChatLimitError(limitFromRefusal(lastError));
    }

    if (!inserted) {
      // All attempts failed; log and throw the last error
      try {
        logClientError('Error sending message via supabase: all insert variants failed', {
          err: lastError,
          conversationId,
          senderId,
        });
      } catch {}
      throw lastError || new Error('Failed to insert message (unknown reason)');
    }

    const resolvedText =
      inserted.text ?? inserted.body ?? inserted.message ?? inserted.content ?? '';

    // Echo the attachment back on the returned message. Callers replace their
    // optimistic copy with this one, so dropping it here made a just-sent image
    // disappear from the thread until the next refetch.
    const resolvedMedia =
      inserted.media_url ?? inserted.media ?? inserted.attachment_url ?? mediaUrl ?? undefined;

    const message: Message = {
      id: inserted.id,
      conversationId: inserted.conversation_id,
      senderId: inserted.sender_id,
      text: resolvedText,
      createdAt: inserted.created_at,
      status: 'sent',
      mediaUrl: resolvedMedia ?? undefined,
      replyTo: inserted.reply_to ?? replyTo ?? undefined,
      isPinned: inserted.is_pinned ?? undefined,
    };

    // Emit event for local UI update
    emitter.emit('messageSent', message);

    return message;
  } catch (error) {
    // A rule refusal, not a fault: no error log, no retry.
    if (error instanceof ChatContactBlockedError || error instanceof NewChatLimitError) throw error;
    console.error('Error sending message:', error);
    try {
      logClientError('Error sending message', { err: error, conversationId, senderId });
    } catch {}
    // A suspended/banned sender (or a recipient whose account went inactive)
    // hits this via the messages INSERT RLS policy -- see
    // 20260726000000_enforce_account_status.sql.
    const accountStatusError = getAccountStatusErrorMessage(error);
    if (accountStatusError) {
      throw new Error(accountStatusError.message);
    }
    throw error;
  }
}

/**
 * Create a new conversation
 */
export async function createConversation(
  participantIds: string[],
  isGroup: boolean = false,
  bountyId?: string,
  creatorId?: string
): Promise<Conversation> {
  try {
    let resolvedCreatorId: string | undefined;
    try {
      const { data } = await supabase.auth.getUser();
      resolvedCreatorId = data.user?.id ?? undefined;
    } catch {
      resolvedCreatorId = undefined;
    }

    if (!resolvedCreatorId) {
      resolvedCreatorId = creatorId;
    }

    if (!resolvedCreatorId) {
      throw new Error('Unable to determine authenticated Supabase user. Please sign in again.');
    }

    // Ensure the authenticating user is always a participant so RLS policies grant access
    const ensureCreatorIncluded = participantIds.includes(resolvedCreatorId)
      ? participantIds
      : [...participantIds, resolvedCreatorId];

    // Sanitize bountyId — route params can stringify undefined as the literal "undefined"
    const safeBountyId =
      bountyId && bountyId !== 'undefined' && UUID_RE.test(bountyId) ? bountyId : null;

    // Use rpc_create_conversation (SECURITY DEFINER) — bypasses RLS on both
    // conversations and conversation_participants, and creates participants atomically.
    const { data: newConversationId, error: rpcError } = await supabase.rpc(
      'rpc_create_conversation',
      {
        p_bounty_id: safeBountyId,
        p_name: '',
        p_participant_ids: ensureCreatorIncluded,
      }
    );

    if (rpcError) {
      try {
        logClientError('Supabase createConversation failed', {
          err: rpcError,
          participantIds,
          bountyId,
        });
      } catch {}
      // A suspended/banned caller hits this via assert_account_active()
      // inside rpc_create_conversation -- see
      // 20260726000000_enforce_account_status.sql.
      const accountStatusError = getAccountStatusErrorMessage(rpcError);
      if (accountStatusError) {
        throw new Error(accountStatusError.message);
      }
      throw rpcError;
    }

    if (!newConversationId) {
      throw new Error('Unable to create conversation: no ID returned from RPC');
    }

    // Fetch the row the RPC just created so we can return full Conversation shape
    const { data: conversationRow, error: fetchConvError } = await supabase
      .from('conversations')
      .select('*')
      .eq('id', newConversationId)
      .single();

    if (fetchConvError) throw fetchConvError;
    const conversation = conversationRow;

    // For 1:1 chats, get the other user's info
    let name = 'New Conversation';
    let avatar: string | undefined;

    if (!isGroup && participantIds.length === 2) {
      // `public_profiles`, not `profiles` — the base table is self-only under
      // RLS, which made this return just the creator's own row (naming the
      // conversation after yourself) or nothing at all.
      const { data: profiles } = await supabase
        .from('public_profiles')
        .select('id, username, display_name, avatar')
        .in('id', participantIds);

      if (profiles && profiles.length > 0) {
        // Name the conversation after the OTHER participant, never the creator.
        const profile = profiles.find(p => p.id !== resolvedCreatorId) ?? profiles[0];
        name = profile.username || profile.display_name || 'Unknown';
        avatar = getProfileAvatarUrl(profile.avatar);
      }
    }

    const newConversation: Conversation = {
      id: conversation.id,
      bountyId: conversation.bounty_id,
      isGroup: conversation.is_group,
      name,
      avatar,
      participantIds,
      updatedAt: conversation.updated_at,
    };

    emitter.emit('conversationCreated', newConversation);

    return newConversation;
  } catch (error) {
    console.error('Error creating conversation:', error);
    throw error;
  }
}

/**
 * The conversation for ONE job between the viewer and the other person.
 *
 * Every job has its own thread (fn_bounty_thread_id), and repeat poster–helper
 * pairs share several jobs, so a job's chat must never fall back to "any
 * conversation the two share" — that is how a helper's message about one job
 * landed in another job's thread (Whole-Job Test, 2026-11-24).
 * rpc_create_conversation returns the job's thread when the other person has
 * an offer on it or was chosen for it (migration 20261010000000), and
 * get_or_create_dm_conversation would not: it matches on the pair alone.
 *
 * With no job id this is a person-to-person conversation, which the pair
 * lookup still serves.
 */
export async function getOrCreateJobThread(
  userId: string,
  otherUserId: string,
  bountyId?: string | null
): Promise<Conversation> {
  const safeBountyId =
    bountyId && bountyId !== 'undefined' && UUID_RE.test(String(bountyId)) ? String(bountyId) : null;
  if (!safeBountyId) return getOrCreateConversation(userId, otherUserId);
  return createConversation([String(userId), String(otherUserId)], false, safeBountyId, String(userId));
}

/**
 * Get or create a 1:1 conversation — single source of truth.
 *
 * Delegates to the `rpc_get_or_create_dm_conversation` SECURITY DEFINER
 * function which acquires a transaction-scoped advisory lock keyed on the
 * canonical (sorted) user pair before checking for an existing thread.
 * This makes the lookup + optional insert atomic, eliminating the race
 * condition that could produce duplicate DM threads when two clients call
 * this method concurrently for the same user pair.
 */
export async function getOrCreateConversation(
  userId: string,
  otherUserId: string,
  bountyId?: string
): Promise<Conversation> {
  // Sanitize bountyId — route params can stringify undefined as the literal "undefined"
  const safeBountyId =
    bountyId && bountyId !== 'undefined' && UUID_RE.test(bountyId) ? bountyId : null;

  const { data: conversationId, error: rpcError } = await supabase.rpc(
    'rpc_get_or_create_dm_conversation',
    {
      p_user_id: userId,
      p_other_user_id: otherUserId,
      p_bounty_id: safeBountyId,
    }
  );

  if (rpcError) {
    try {
      logClientError('rpc_get_or_create_dm_conversation failed', {
        err: rpcError,
        userId,
        otherUserId,
        bountyId,
      });
    } catch {
      /* ignore secondary logging failure */
    }
    // A suspended/banned caller hits this via assert_account_active() inside
    // rpc_get_or_create_dm_conversation -- see
    // 20260726000000_enforce_account_status.sql.
    const accountStatusError = getAccountStatusErrorMessage(rpcError);
    if (accountStatusError) {
      throw new Error(accountStatusError.message);
    }
    throw rpcError;
  }

  if (!conversationId) {
    throw new Error('rpc_get_or_create_dm_conversation returned no conversation ID');
  }

  // Fetch enriched conversation details from the local fetch helper so the
  // returned shape is consistent with the rest of the application.
  const conversations = await fetchConversations(userId);
  const found = conversations.find(c => c.id === conversationId);
  if (found) return found;

  // Fallback: build a minimal Conversation from the bare ID so callers are
  // never left without a usable object even if fetchConversations is slow or
  // returns a stale cache that doesn't yet include the new conversation.
  return {
    id: conversationId,
    isGroup: false,
    name: 'Conversation',
    bountyId: safeBountyId ?? undefined,
    participantIds: [userId, otherUserId],
  };
}

/**
 * Soft delete a conversation for the current user
 */
export async function softDeleteConversation(
  conversationId: string,
  userId: string
): Promise<void> {
  try {
    const { error } = await supabase
      .from('conversation_participants')
      .update({ deleted_at: new Date().toISOString() })
      .eq('conversation_id', conversationId)
      .eq('user_id', userId);

    if (error) throw error;

    emitter.emit('conversationDeleted', conversationId);
  } catch (error) {
    console.error('Error soft deleting conversation:', error);
    throw error;
  }
}

/**
 * Mark conversation as read for the current user. Throws on failure so a
 * caller that cleared the unread badge optimistically can put it back.
 */
export async function markAsRead(conversationId: string, userId: string): Promise<void> {
  try {
    const { error } = await supabase
      .from('conversation_participants')
      .update({ last_read_at: new Date().toISOString() })
      .eq('conversation_id', conversationId)
      .eq('user_id', userId);

    if (error) throw error;
  } catch (error) {
    console.error('Error marking conversation as read:', error);
    throw error;
  }
}

/**
 * Subscribe to a user's place in their conversations: added to one, removed,
 * read, deleted. New messages come from {@link subscribeToConversationRows}.
 *
 * Reference-counted: if another caller is already subscribed to this user's
 * conversations channel, this joins the existing channel rather than creating
 * a duplicate, and every listener (not just the first) is notified on update.
 * Returns an unsubscribe function scoped to this specific listener — the
 * underlying channel is only torn down once every listener has unsubscribed.
 */
export function subscribeToConversations(userId: string, onUpdate: () => void): () => void {
  const channelName = `conversations:${userId}`;

  let entry = subscriptions.get(channelName);
  if (!entry) {
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach(fn => fn());

    // The map key stays fixed so concurrent subscribers share one channel;
    // the realtime topic is unique so a resubscribe racing the previous
    // channel's async removeChannel() doesn't get that channel back (see
    // lib/utils/realtime-topic).
    const channel = supabase
      .channel(uniqueRealtimeTopic(channelName))
      .on(
        'postgres_changes',
        {
          event: '*',
          schema: 'public',
          table: 'conversation_participants',
          filter: `user_id=eq.${userId}`,
        },
        notify
      )
      // Back after a drop: refetch what was missed (lib/services/realtime-health).
      .subscribe(realtimeStatusHandler('conversations', notify));

    entry = { channel, listeners };
    subscriptions.set(channelName, entry);
  }

  entry.listeners.add(onUpdate);

  return () => {
    const current = subscriptions.get(channelName);
    if (!current) return;
    current.listeners.delete(onUpdate);
    if (current.listeners.size === 0) {
      supabase.removeChannel(current.channel).catch(() => {});
      subscriptions.delete(channelName);
    }
  };
}

/** The most values Realtime accepts in one `in.(…)` filter. */
const REALTIME_IN_FILTER_LIMIT = 100;

/**
 * Subscribe to changes of these conversations only (a new message updates its
 * conversation). Without a filter, the database checks every conversation
 * change in the app against every open inbox (#1184).
 *
 * Reference-counted like {@link subscribeToConversations}, per set of ids.
 *
 * @param catchUpOnJoin also call `onUpdate` once the channel is up. For a set
 *   that replaces an earlier one: a message sent during the switch, such as the
 *   first one in a new chat, would otherwise be missed.
 */
export function subscribeToConversationRows(
  conversationIds: string[],
  onUpdate: () => void,
  { catchUpOnJoin = false }: { catchUpOnJoin?: boolean } = {}
): () => void {
  const ids = [...new Set(conversationIds)].sort();
  if (ids.length === 0) return () => {};
  const channelName = `conversation-rows:${ids.join(',')}`;

  let entry = subscriptions.get(channelName);
  if (!entry) {
    const listeners = new Set<() => void>();
    const notify = () => listeners.forEach(fn => fn());

    // The topic is only a label, so it doesn't carry the ids.
    const channel = supabase.channel(uniqueRealtimeTopic('conversation-rows'));
    for (let i = 0; i < ids.length; i += REALTIME_IN_FILTER_LIMIT) {
      channel.on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'conversations',
          filter: `id=in.(${ids.slice(i, i + REALTIME_IN_FILTER_LIMIT).join(',')})`,
        },
        notify
      );
    }
    const onStatus = realtimeStatusHandler('conversation-rows', notify);
    let joined = false;
    channel.subscribe((status, err) => {
      if (status === 'SUBSCRIBED' && !joined) {
        joined = true;
        if (catchUpOnJoin) notify();
      }
      onStatus(status, err);
    });

    entry = { channel, listeners };
    subscriptions.set(channelName, entry);
  }

  entry.listeners.add(onUpdate);

  return () => {
    const current = subscriptions.get(channelName);
    if (!current) return;
    current.listeners.delete(onUpdate);
    if (current.listeners.size === 0) {
      supabase.removeChannel(current.channel).catch(() => {});
      subscriptions.delete(channelName);
    }
  };
}

/**
 * Subscribe to realtime updates for messages in a conversation.
 *
 * Reference-counted like {@link subscribeToConversations} — see there for
 * details. Returns an unsubscribe function scoped to this specific listener.
 */
export function subscribeToMessages(
  conversationId: string,
  onUpdate: (message?: Message) => void
): () => void {
  const channelName = `messages:${conversationId}`;

  let entry = subscriptions.get(channelName);
  if (!entry) {
    const listeners = new Set<(message?: Message) => void>();

    // The map key stays fixed so concurrent subscribers share one channel;
    // the realtime topic is unique so a resubscribe racing the previous
    // channel's async removeChannel() doesn't get that channel back (see
    // lib/utils/realtime-topic).
    const channel = supabase
      .channel(uniqueRealtimeTopic(channelName))
      .on(
        'postgres_changes',
        {
          event: 'INSERT',
          schema: 'public',
          table: 'messages',
          filter: `conversation_id=eq.${conversationId}`,
        },
        payload => {
          // The same mapping as a fetched row, so a live message keeps its
          // message_type: a server event card arriving in realtime must not
          // read as a person's text (lib/utils/hired-phase.ts isServerMessage).
          const message: Message = messageFromRow(payload.new);
          listeners.forEach(fn => fn(message));
        }
      )
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'messages',
          filter: `conversation_id=eq.${conversationId}`,
        },
        () => {
          listeners.forEach(fn => fn());
        }
      )
      // Back after a drop: a call with no message makes each listener
      // refetch, picking up what arrived while the channel was down.
      .subscribe(realtimeStatusHandler('messages', () => listeners.forEach(fn => fn())));

    entry = { channel, listeners: listeners as Set<(...args: any[]) => void> };
    subscriptions.set(channelName, entry);
  }

  (entry.listeners as Set<(message?: Message) => void>).add(onUpdate);

  return () => {
    const current = subscriptions.get(channelName);
    if (!current) return;
    current.listeners.delete(onUpdate);
    if (current.listeners.size === 0) {
      supabase.removeChannel(current.channel).catch(() => {});
      subscriptions.delete(channelName);
    }
  };
}

/**
 * Force-remove a channel and all of its listeners by name, regardless of
 * refcount. Prefer the unsubscribe function returned by subscribeToX for
 * normal cleanup — this is for full teardown (e.g. sign-out).
 */
export async function unsubscribe(channelNameOrId: string): Promise<void> {
  const entry = subscriptions.get(channelNameOrId);
  if (entry) {
    await supabase.removeChannel(entry.channel);
    subscriptions.delete(channelNameOrId);
  }
}

/**
 * Unsubscribe from all channels
 */
export async function unsubscribeAll(): Promise<void> {
  for (const [name, entry] of subscriptions.entries()) {
    await supabase.removeChannel(entry.channel);
    subscriptions.delete(name);
  }
}

/**
 * Event emitter for UI updates
 */
export function on(event: string, handler: (...args: any[]) => void): void {
  emitter.on(event, handler);
}

export function off(event: string, handler: (...args: any[]) => void): void {
  emitter.off(event, handler);
}

/**
 * Get the EventEmitter instance (for advanced use cases)
 */
export function getEmitter(): EventEmitter {
  return emitter;
}
