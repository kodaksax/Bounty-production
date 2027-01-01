// Founder alerts for contact details shared in chat.
//
// Why: the listing check (moderation sweep) scans bounty titles and
// descriptions, but nothing on the server looked at chat. On 2026-12-14 two
// listings were approved "with a watch for off-platform contact", and on
// 2026-12-15 their poster sent a Gmail address to seven applicants and then a
// phone number spelled in words. Nobody was told.
//
// What it does, once per moderation-sweep run (every 10 minutes):
//   1. Reads chat messages from the last `windowMinutes` (default 30, so a
//      skipped run is covered by the next one).
//   2. Runs findContactDetails() on each, and on each message read with its
//      sender's few messages before it (contactKindsByMessage), so a number
//      sent in pieces is caught too. The message text is never copied
//      into the alert; the alert only says which kinds were found and where.
//   3. Groups hits by sender and UTC day and inserts one moderation_alerts row
//      per group, keyed `chat_contact:<sender>:<yyyy-mm-dd>` so repeats are
//      ignored. run_moderation_sweep() then hands every not-yet-fanned-out
//      alert to fn_notify_admins in the same run, exactly like listing alerts.
//
// Severity: 'high' (push + email) when one sender shares contact details in
// two or more conversations in a day, which is how scams fan out; 'medium'
// (push + bell) for a single conversation, which is often an innocent
// "here's my number" between a poster and the helper they hired.
//
// Staff accounts (profiles.is_internal) are skipped: concierge messages from
// bountysupport pass a client's address or number to a helper on purpose.
//
// Never fatal: every failure is returned in `error` and the sweep goes on.

import {
  findContactDetails,
  numberOnlyDigits,
  numberPiecesCompletePhone,
  NUMBER_PIECES_MESSAGES,
  NUMBER_PIECES_WINDOW_MS,
  type ContactDetailKind,
} from './contact-details.ts';

export interface ChatMessageRow {
  id: string;
  conversation_id: string | null;
  sender_id: string | null;
  text: string | null;
  created_at: string;
}

export interface ConversationRow {
  id: string;
  bounty_id: string | null;
}

export interface BountyRow {
  id: string;
  poster_id: string | null;
  accepted_by: string | null;
}

export interface ProfileRow {
  id: string;
  username: string | null;
  /** Bounty staff (bountysupport and the team). Their concierge messages often carry a client's number on purpose. */
  is_internal?: boolean | null;
}

export interface ChatContactAlertRow {
  alert_key: string;
  threshold_key: 'chat_contact_details';
  bounty_id: string | null;
  poster_id: string | null;
  severity: 'high' | 'medium';
  summary: string;
  detail: {
    sender_id: string;
    sender_role: 'poster' | 'helper' | 'applicant' | 'unknown';
    kinds: ContactDetailKind[];
    conversation_ids: string[];
    message_ids: string[];
    bounty_ids: string[];
    first_seen_at: string;
  };
}

type Result<T> = Promise<{ data: T | null; error: { message?: string } | null }>;

/** The slice of the service-role client this module needs, so tests can fake it. */
export interface ChatContactAlertsClient {
  recentMessages(sinceIso: string, limit: number): Result<ChatMessageRow[]>;
  conversations(ids: string[]): Result<ConversationRow[]>;
  bounties(ids: string[]): Result<BountyRow[]>;
  profiles(ids: string[]): Result<ProfileRow[]>;
  insertAlerts(rows: ChatContactAlertRow[]): Result<unknown>;
}

export interface ChatContactAlertsOutcome {
  scanned: number;
  flagged_messages: number;
  alerts: number;
  error?: string;
}

const KIND_LABEL: Record<ContactDetailKind, string> = {
  email: 'an email address',
  phone: 'a phone number',
  webmail: 'an email account to move the chat to',
};

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function joinWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** How many of a sender's earlier messages are read with each message, and how far back. */
const SPREAD_MESSAGES = 4;
const SPREAD_WINDOW_MS = 30 * 60_000;

/**
 * Contact details per message id. A message with none of its own is also read
 * together with its sender's last 4 messages in the same conversation from
 * the 30 minutes before it (20261227210000): on Dec 26 two accounts sent a
 * phone number as "550", "555", "5055" in separate messages. A kind found
 * that way counts only when this message completes it. Mirrors
 * fn_messages_contact_before_escrow.
 */
export function contactKindsByMessage(messages: ChatMessageRow[]): Map<string, ContactDetailKind[]> {
  const result = new Map<string, ContactDetailKind[]>();
  const ordered = [...messages].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const earlier = new Map<string, ChatMessageRow[]>();
  for (const message of ordered) {
    if (!message.text || !message.text.trim()) continue;
    let kinds = findContactDetails(message.text);
    const key = `${message.conversation_id}:${message.sender_id}`;
    const before = earlier.get(key) ?? [];
    if (!kinds.includes('phone') && !kinds.includes('email') && message.sender_id && message.conversation_id) {
      const at = Date.parse(message.created_at);
      const recent = before.filter(m => at - Date.parse(m.created_at) <= SPREAD_WINDOW_MS).slice(-SPREAD_MESSAGES);
      if (recent.length > 0) {
        const prev = recent.map(m => m.text).join(' ');
        const alone = findContactDetails(prev);
        const together = findContactDetails(`${prev} ${message.text}`);
        kinds = unique([...kinds, ...together.filter(k => !alone.includes(k))]);
      }
    }
    // A number sent in small pieces (20270101120000): the
    // sender's number-only messages from the last 60 minutes, read as one run
    // of digits ending in this one. Mirrors fn_chat_number_pieces_phone.
    if (!kinds.includes('phone') && message.sender_id && message.conversation_id) {
      const current = numberOnlyDigits(message.text);
      if (current) {
        const at = Date.parse(message.created_at);
        const pieces = before
          .filter(m => at - Date.parse(m.created_at) <= NUMBER_PIECES_WINDOW_MS)
          .slice(-NUMBER_PIECES_MESSAGES)
          .map(m => numberOnlyDigits(m.text))
          .filter((d): d is string => d !== null);
        if (numberPiecesCompletePhone(pieces, current)) kinds = unique([...kinds, 'phone']);
      }
    }
    before.push(message);
    earlier.set(key, before);
    if (kinds.length > 0) result.set(message.id, kinds);
  }
  return result;
}

/** Build the alert rows from already-loaded data. Pure, for tests. */
export function buildChatContactAlerts(
  messages: ChatMessageRow[],
  conversations: ConversationRow[],
  bounties: BountyRow[],
  profiles: ProfileRow[],
  kindsById: Map<string, ContactDetailKind[]> = contactKindsByMessage(messages),
): ChatContactAlertRow[] {
  const conversationBounty = new Map(conversations.map(c => [c.id, c.bounty_id]));
  const bountyById = new Map(bounties.map(b => [b.id, b]));
  const username = new Map(profiles.map(p => [p.id, p.username]));
  const internal = new Set(profiles.filter(p => p.is_internal).map(p => p.id));

  type Group = { sender: string; day: string; hits: Array<{ message: ChatMessageRow; kinds: ContactDetailKind[] }> };
  const groups = new Map<string, Group>();

  for (const message of messages) {
    if (!message.sender_id || !message.conversation_id || !message.text) continue;
    if (internal.has(message.sender_id)) continue;
    const kinds = kindsById.get(message.id) ?? [];
    if (kinds.length === 0) continue;
    const day = message.created_at.slice(0, 10);
    const key = `${message.sender_id}:${day}`;
    const group = groups.get(key) ?? { sender: message.sender_id, day, hits: [] };
    group.hits.push({ message, kinds });
    groups.set(key, group);
  }

  const rows: ChatContactAlertRow[] = [];
  for (const group of groups.values()) {
    const hits = [...group.hits].sort((a, b) => a.message.created_at.localeCompare(b.message.created_at));
    const conversationIds = unique(hits.map(h => h.message.conversation_id as string));
    const bountyIds = unique(
      conversationIds.map(id => conversationBounty.get(id)).filter((id): id is string => !!id),
    );
    const kinds = unique(hits.flatMap(h => h.kinds)).sort() as ContactDetailKind[];
    const firstBounty = bountyIds.length > 0 ? bountyById.get(bountyIds[0]) : undefined;

    let role: ChatContactAlertRow['detail']['sender_role'] = 'unknown';
    if (firstBounty) {
      if (firstBounty.poster_id === group.sender) role = 'poster';
      else if (firstBounty.accepted_by === group.sender) role = 'helper';
      else role = 'applicant';
    }

    const who = username.get(group.sender) ? `@${username.get(group.sender)}` : 'A user';
    const roleWord = role === 'unknown' ? '' : ` (${role})`;
    const where = conversationIds.length === 1 ? 'one chat' : `${conversationIds.length} chats`;
    const what = joinWords(kinds.map(k => KIND_LABEL[k]));

    rows.push({
      alert_key: `chat_contact:${group.sender}:${group.day}`,
      threshold_key: 'chat_contact_details',
      bounty_id: firstBounty?.id ?? null,
      poster_id: firstBounty?.poster_id ?? null,
      severity: conversationIds.length >= 2 ? 'high' : 'medium',
      summary: `${who}${roleWord} shared ${what} in ${where}.`,
      detail: {
        sender_id: group.sender,
        sender_role: role,
        kinds,
        conversation_ids: conversationIds,
        message_ids: hits.map(h => h.message.id),
        bounty_ids: bountyIds,
        first_seen_at: hits[0].message.created_at,
      },
    });
  }
  return rows;
}

/** Scan recent chat and insert founder alerts. Never throws. */
export async function raiseChatContactAlerts(
  client: ChatContactAlertsClient,
  options: { now?: Date; windowMinutes?: number; limit?: number } = {},
): Promise<ChatContactAlertsOutcome> {
  const now = options.now ?? new Date();
  const windowMinutes = options.windowMinutes ?? 30;
  const limit = options.limit ?? 2000;
  const since = new Date(now.getTime() - windowMinutes * 60_000).toISOString();
  const outcome: ChatContactAlertsOutcome = { scanned: 0, flagged_messages: 0, alerts: 0 };

  try {
    const messages = await client.recentMessages(since, limit);
    if (messages.error) return { ...outcome, error: `messages: ${messages.error.message ?? 'unknown'}` };
    const rows = messages.data ?? [];
    outcome.scanned = rows.length;

    const kindsById = contactKindsByMessage(rows);
    const flagged = rows.filter(m => kindsById.has(m.id));
    outcome.flagged_messages = flagged.length;
    if (flagged.length === 0) return outcome;

    const conversationIds = unique(flagged.map(m => m.conversation_id).filter((id): id is string => !!id));
    const senderIds = unique(flagged.map(m => m.sender_id).filter((id): id is string => !!id));

    const conversations = await client.conversations(conversationIds);
    const conversationRows = conversations.data ?? [];
    const bountyIds = unique(conversationRows.map(c => c.bounty_id).filter((id): id is string => !!id));
    const bounties = bountyIds.length > 0 ? await client.bounties(bountyIds) : { data: [], error: null };
    const profiles = await client.profiles(senderIds);

    const alerts = buildChatContactAlerts(flagged, conversationRows, bounties.data ?? [], profiles.data ?? [], kindsById);
    if (alerts.length === 0) return outcome;

    const inserted = await client.insertAlerts(alerts);
    if (inserted.error) return { ...outcome, error: `insert: ${inserted.error.message ?? 'unknown'}` };
    outcome.alerts = alerts.length;
    return outcome;
  } catch (e) {
    return { ...outcome, error: String(e) };
  }
}
