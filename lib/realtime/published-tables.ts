/**
 * Tables in the `supabase_realtime` publication, i.e. the only ones a client
 * may name in a postgres_changes subscription.
 *
 * This matters more than it looks: the Realtime server validates every binding
 * on a channel together. One table that isn't published makes it reject them
 * ALL, while the client still reports SUBSCRIBED. The job thread subscribed to
 * two unpublished tables next to `bounties` and so never received any event.
 *
 * __tests__/unit/realtime-published-tables.test.ts holds this list to the
 * migrations, and every subscription in the app to this list.
 */
export const REALTIME_PUBLISHED_TABLES = [
  'bounties',
  'bounty_requests',
  'completion_ready',
  'completion_submissions',
  'conversation_participants',
  'conversations',
  'messages',
  'notifications',
  'profiles',
  'user_follows',
] as const;

export type RealtimeTable = (typeof REALTIME_PUBLISHED_TABLES)[number];
