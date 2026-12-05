import { RealtimeChannel } from '@supabase/supabase-js';
import { supabase } from '../supabase';
import { uniqueRealtimeTopic } from '../utils/realtime-topic';
import { realtimeStatusHandler } from './realtime-health';

/**
 * Reference-counted realtime subscription for a user's notifications feed,
 * following the exact pattern proven in lib/services/supabase-messaging.ts
 * (subscribeToConversations/subscribeToMessages). Needed because both the
 * notification bell (badge count) and the Notification Center screen
 * subscribe to the same `notifications:${userId}` feed simultaneously — a
 * naive per-consumer channel would open two duplicate realtime channels.
 */

interface SubscriptionEntry {
  channel: RealtimeChannel;
  listeners: Set<() => void>;
}

const subscriptions: Map<string, SubscriptionEntry> = new Map();

export function subscribeToNotifications(userId: string, onInsertOrUpdate: () => void): () => void {
  const channelName = `notifications:${userId}`;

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
        { event: 'INSERT', schema: 'public', table: 'notifications', filter: `user_id=eq.${userId}` },
        notify
      )
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'notifications', filter: `user_id=eq.${userId}` },
        notify
      )
      // Back after a drop: refetch what was missed (lib/services/realtime-health).
      .subscribe(realtimeStatusHandler('notifications', notify));

    entry = { channel, listeners };
    subscriptions.set(channelName, entry);
  }

  entry.listeners.add(onInsertOrUpdate);

  return () => {
    const current = subscriptions.get(channelName);
    if (!current) return;
    current.listeners.delete(onInsertOrUpdate);
    if (current.listeners.size === 0) {
      supabase.removeChannel(current.channel).catch(() => {});
      subscriptions.delete(channelName);
    }
  };
}

/** Whether the shared channel for this user is currently subscribed (SUBSCRIBED state). */
export function isNotificationsChannelConnected(userId: string): boolean {
  const entry = subscriptions.get(`notifications:${userId}`);
  return entry?.channel.state === 'joined';
}
