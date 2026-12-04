import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { logger } from 'lib/utils/error-logger';
import type { Bounty } from './database.types';

// Queue item types
export type QueueItemType = 'bounty' | 'message' | 'notification_action';

export interface QueueItem {
  id: string;
  type: QueueItemType;
  // Timestamp of creation or last activity. This is updated when processing
  // attempts occur so callers that show "last activity" can use the same field.
  timestamp: number;
  retryCount: number;
  data: BountyQueueData | MessageQueueData | NotificationActionQueueData;
  // Timestamp of the last processing attempt (used for backoff). 0 or undefined means never attempted.
  lastAttempt?: number;
  status: 'pending' | 'processing' | 'failed';
  error?: string;
}

export interface NotificationActionQueueData {
  action: 'mark_read' | 'mark_unread' | 'archive';
  notificationIds: string[];
}

export interface BountyQueueData {
  bounty: Omit<Bounty, 'id' | 'created_at'>;
  tempId?: string; // Temporary ID for optimistic UI
}

export interface MessageQueueData {
  conversationId: string;
  text: string;
  senderId: string;
  tempId?: string; // Temporary ID for optimistic UI
  // Id the message is inserted with, so a replay of an attempt that already
  // reached the server can't store it twice. Absent on items queued by older builds.
  clientMessageId?: string;
  isEncrypted?: boolean; // optional flag indicating queued payload is encrypted
  mediaUrl?: string | null; // public URL of an attachment uploaded before going offline
  replyTo?: string | null; // id of the message this one quotes, if it is a reply
}

const QUEUE_KEY = 'offline-queue-v1';
const MAX_RETRIES = 3;
const INITIAL_BACKOFF_MS = 1000; // 1 second

class OfflineQueueService {
  private queue: QueueItem[] = [];
  private isOnline = true;
  private isProcessing = false;
  private listeners: Set<() => void> = new Set();

  constructor() {
    // Listen for network state changes
    NetInfo.addEventListener(state => {
      const wasOffline = !this.isOnline;
      this.isOnline = !!state.isConnected;
      
      // If we just came back online, process the queue
        if (wasOffline && this.isOnline) {
          // Reset backoff timers for pending items so we attempt flush immediately
          this.flushQueue();
        }
    });

    // Load queue from storage on initialization
    this.loadQueue();
  }

  /**
   * Reset backoff timers for pending items and trigger processing immediately.
   * Useful when connectivity is restored and we want to flush queued actions.
   */
  async flushQueue() {
    let changed = false;
    const now = Date.now();
    this.queue = this.queue.map(item => {
      // Only touch items that are pending or failed (we may want to retry failed on reconnect)
      if (item.status === 'pending' || item.status === 'failed') {
        // Reset lastAttempt so backoff logic allows immediate attempt
        changed = true;
        return { ...item, lastAttempt: 0, status: 'pending', timestamp: now };
      }
      return item;
    });

    if (changed) {
      await this.saveQueue();
    }

    // Kick off processing if online
    if (this.isOnline) {
      this.processQueue();
    }
  }

  /**
   * Add a listener for queue changes
   */
  addListener(listener: () => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Notify all listeners of queue changes
   */
  private notifyListeners() {
    this.listeners.forEach(listener => listener());
  }

  /**
   * Load queue from AsyncStorage
   */
  private async loadQueue() {
    try {
      const stored = await AsyncStorage.getItem(QUEUE_KEY);
      if (stored) {
        this.queue = JSON.parse(stored);

        // An item persisted as 'processing' means the app was killed (or
        // crashed) mid-request on a previous run — nothing can still be
        // in flight for it now. processQueue() only ever picks up 'pending'
        // items, so without this reset such an item would stay stuck at
        // 'processing' forever: never retried, never surfaced as 'failed',
        // and invisible to any retry UI.
        let recoveredStuckItems = false;
        this.queue = this.queue.map(item => {
          if (item.status === 'processing') {
            recoveredStuckItems = true;
            return { ...item, status: 'pending' as const };
          }
          return item;
        });
        if (recoveredStuckItems) {
          await this.saveQueue();
        }

  logger.info(`Loaded ${this.queue.length} items from offline queue`);
        // Debug: inspect queued bounty items for attachments_json presence
        try {
          this.queue.forEach(q => {
            if (q.type === 'bounty') {
              const b = (q.data as BountyQueueData).bounty as any
              const hasAttachmentsJson = !!b?.attachments_json
              const attachmentsLen = Array.isArray(b?.attachments) ? b.attachments.length : 0
              if (!hasAttachmentsJson && attachmentsLen > 0) {
              }
            }
          })
        } catch (e) {
          logger.warning('[offlineQueue] error inspecting loaded queue for debug', { error: (e as any)?.message })
        }
        
        // Process if online
        if (this.isOnline) {
          this.processQueue();
        }
      }
    } catch (error) {
      console.error('Failed to load offline queue:', error);
    }
  }

  /**
   * Save queue to AsyncStorage
   */
  private async saveQueue() {
    try {
      await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(this.queue));
      this.notifyListeners();
    } catch (error) {
      console.error('Failed to save offline queue:', error);
    }
  }

  /**
   * Add an item to the queue.
   *
   * Bounty dedup: if a pending/failed bounty with the same poster_id + normalized
   * title (case-insensitive, trimmed) is already queued, replace its payload and
   * reset retry state instead of appending a duplicate. This prevents repeated
   * submissions of the same bounty (e.g. user retrying while offline or while a
   * transient error is occurring) from all being posted at once when connectivity
   * is restored.
   */
  async enqueue(type: QueueItemType, data: BountyQueueData | MessageQueueData | NotificationActionQueueData): Promise<QueueItem> {
    if (type === 'bounty') {
      const newBounty = (data as BountyQueueData)?.bounty as any;
      const newTitle = typeof newBounty?.title === 'string' ? newBounty.title.toLowerCase().trim() : '';
      const newPosterId = newBounty?.poster_id || newBounty?.user_id;

      if (newTitle && newPosterId) {
        const existingIdx = this.queue.findIndex(q => {
          if (q.type !== 'bounty') return false;
          if (q.status !== 'pending' && q.status !== 'failed') return false;
          const b = (q.data as BountyQueueData)?.bounty as any;
          const existingTitle = typeof b?.title === 'string' ? b.title.toLowerCase().trim() : '';
          const existingPoster = b?.poster_id || b?.user_id;
          return existingPoster === newPosterId && existingTitle === newTitle;
        });

        if (existingIdx !== -1) {
          const existing = this.queue[existingIdx];
          // Replace payload with the latest submission and reset retry state so it
          // reflects the user's most recent intent. Preserve the original id so any
          // optimistic UI references remain stable.
          const refreshed: QueueItem = {
            ...existing,
            data,
            timestamp: Date.now(),
            lastAttempt: 0,
            retryCount: 0,
            status: 'pending',
            error: undefined,
          };
          this.queue[existingIdx] = refreshed;
          await this.saveQueue();
          // Avoid logging user-generated content (title) or poster id; log only
          // a non-identifying length and the queue item id for traceability.
          logger.info(`Deduped queued bounty (titleLen=${newTitle.length}); reused item ${refreshed.id}`);

          if (this.isOnline) {
            this.processQueue();
          }

          return refreshed;
        }
      }
    }

    const item: QueueItem = {
      id: `${type}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      type,
      timestamp: Date.now(),
      lastAttempt: 0,
      retryCount: 0,
      data,
      status: 'pending',
    };

    this.queue.push(item);
    await this.saveQueue();

    logger.info(`Enqueued ${type} item: ${item.id}`)

    // Extra debug: if this is a bounty, print whether attachments are present on the queued payload
    try {
      if (type === 'bounty') {
        const payload = (data as BountyQueueData).bounty as any
        const hasAttachmentsJson = !!payload?.attachments_json
        const attachmentsArrayLength = Array.isArray(payload?.attachments) ? payload.attachments.length : 0
        logger.info(`[offlineQueue] queued bounty payload attachments_json: ${hasAttachmentsJson}, attachments.length: ${attachmentsArrayLength}`)
      }
    } catch (e) {
      logger.warning('[offlineQueue] failed to inspect queued payload for debug', { error: (e as any)?.message })
    }

    // If online, try to process immediately
    if (this.isOnline) {
      this.processQueue();
    }

    return item;
  }

  /**
   * Process the queue - retry failed items
   */
  async processQueue() {
    if (this.isProcessing || !this.isOnline) {
      return;
    }

    this.isProcessing = true;

    try {
      // Get all pending items
      const pendingItems = this.queue.filter(item => item.status === 'pending');

      if (pendingItems.length === 0) {
        return;
      }


      for (const item of pendingItems) {
        // Check if item has exceeded max retries
        if (item.retryCount >= MAX_RETRIES) {
              const failedAt = Date.now();
              item.status = 'failed';
              item.error = 'Max retries exceeded';
              item.timestamp = failedAt;
              console.error(`❌ Item ${item.id} failed: max retries exceeded`);
          continue;
        }

        // Calculate backoff delay based on last attempt (or allow immediate attempt if never tried)
        const backoffMs = INITIAL_BACKOFF_MS * Math.pow(2, item.retryCount);
        const lastAttemptAt = item.lastAttempt ?? 0;
        const timeSinceLastAttempt = Date.now() - lastAttemptAt;

        if (lastAttemptAt !== 0 && timeSinceLastAttempt < backoffMs) {
          // Too soon to retry, skip for now
          continue;
        }

        // Mark as processing and record attempt time
        const attemptAt = Date.now();
        item.status = 'processing';
        item.lastAttempt = attemptAt;
        item.timestamp = attemptAt;
        await this.saveQueue();

        try {
          // Process based on type
          if (item.type === 'bounty') {
            await this.processBountyItem(item);
          } else if (item.type === 'message') {
            await this.processMessageItem(item);
          } else if (item.type === 'notification_action') {
            await this.processNotificationActionItem(item);
          }

          // Remove from queue on success
          this.queue = this.queue.filter(i => i.id !== item.id);
        } catch (error) {
          // Mark as pending for retry and record last attempt time
          const attemptFailAt = Date.now();
          item.status = 'pending';
          item.retryCount++;
          item.lastAttempt = attemptFailAt;
          item.timestamp = attemptFailAt;
          item.error = error instanceof Error ? error.message : 'Unknown error';
          console.error(`⚠️ Failed to process item ${item.id}, retry ${item.retryCount}/${MAX_RETRIES}:`, error);
        }

        await this.saveQueue();
      }
    } finally {
      this.isProcessing = false;
    }
  }

  /**
   * Process a bounty queue item
   */
  private async processBountyItem(item: QueueItem) {
    const data = item.data as BountyQueueData;
    // Import bounty service dynamically to avoid circular dependency
      try {
        // Debug: show attachments_json presence before processing
        const b = data.bounty as any
        const hasAttachmentsJson = !!b?.attachments_json
        const attachmentsLen = Array.isArray(b?.attachments) ? b.attachments.length : 0
        logger.info(`[offlineQueue] processing queued bounty item ${item.id} - attachments_json: ${hasAttachmentsJson}, attachments.length: ${attachmentsLen}`)
      } catch (e) {
        logger.warning('[offlineQueue] failed to inspect bounty payload before processing', { error: (e as any)?.message })
      }
      const { bountyService } = await import('./bounty-service');
      await bountyService.processQueuedBounty(data.bounty);
  }

  /**
   * Process a message queue item
   */
  private async processMessageItem(item: QueueItem) {
    const data = item.data as MessageQueueData;
    // Import message service dynamically to avoid circular dependency
    const { messageService } = await import('./message-service');
    await messageService.processQueuedMessage(
      data.conversationId,
      data.text,
      data.senderId,
      data.mediaUrl,
      data.replyTo,
      data.clientMessageId
    );
  }

  /**
   * Process a notification-action queue item (mark read/unread, archive)
   * taken while offline.
   */
  private async processNotificationActionItem(item: QueueItem) {
    const data = item.data as NotificationActionQueueData;
    const { notificationService } = await import('./notification-service');
    if (data.action === 'mark_read') {
      await notificationService.markAsRead(data.notificationIds);
    } else if (data.action === 'mark_unread') {
      await notificationService.markAsUnread(data.notificationIds);
    } else if (data.action === 'archive') {
      await notificationService.archiveNotifications(data.notificationIds);
    }
  }

  /**
   * Get all queue items
   */
  getQueue(): QueueItem[] {
    return [...this.queue];
  }

  /**
   * Get queue items by type
   */
  getQueueByType(type: QueueItemType): QueueItem[] {
    return this.queue.filter(item => item.type === type);
  }

  /**
   * Remove an item from the queue
   */
  async removeItem(itemId: string): Promise<boolean> {
    const initialLength = this.queue.length;
    this.queue = this.queue.filter(item => item.id !== itemId);
    
    if (this.queue.length < initialLength) {
      await this.saveQueue();
      return true;
    }
    
    return false;
  }

  /**
   * Clear all failed items from the queue
   */
  async clearFailedItems() {
    const before = this.queue.length;
    this.queue = this.queue.filter(item => item.status !== 'failed');
    const removed = before - this.queue.length;
    
    if (removed > 0) {
      await this.saveQueue();
    }
  }

  /**
   * Retry a specific item
   */
  async retryItem(itemId: string) {
    const item = this.queue.find(i => i.id === itemId);
    
    if (!item) {
      return false;
    }

    // Reset retry count and mark as pending
    item.status = 'pending';
    item.retryCount = 0;
    // Allow immediate retry by clearing lastAttempt
    item.lastAttempt = 0;
    // Update timestamp to indicate retry/reset action
    item.timestamp = Date.now();
    item.error = undefined;
    
    await this.saveQueue();

    // Process immediately if online
    if (this.isOnline) {
      this.processQueue();
    }

    return true;
  }

  /**
   * Check if there are pending items
   */
  hasPendingItems(): boolean {
    return this.queue.some(item => item.status === 'pending' || item.status === 'processing');
  }

  /**
   * Get current online status
   */
  getOnlineStatus(): boolean {
    return this.isOnline;
  }
}

// Export singleton instance
export const offlineQueueService = new OfflineQueueService();
