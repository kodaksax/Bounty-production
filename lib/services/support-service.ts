/**
 * Support chat with the Bounty team (PostHog Support), for every platform the
 * app runs on: iOS, Android and the Expo web build.
 *
 * The app never talks to PostHog's conversations API itself:
 * posthog-react-native has none (only posthog-js does, as a DOM widget), and
 * the identity hash that proves who owns a ticket must stay on the server. The
 * `support-conversations` edge function does both, so this module is a thin
 * client for it.
 *
 * Who the server treats you as:
 *   - signed in: the Supabase access token rides along (invokePayments adds it),
 *     and the server speaks to PostHog as that account. Conversations follow
 *     the account to every device, and only that account can read them.
 *   - signed out: a guest. The device keeps a random session id in secure
 *     storage and sends it; the server scopes tickets to it. A new guest
 *     conversation needs an email so the team can reply.
 *
 * This is support from the Bounty team only. Poster ↔ hunter chat is the
 * separate messaging system (lib/services/message-service and friends).
 */
import { Platform } from 'react-native';
import { getAnonymousId, getSessionId } from '../posthog';
import { getSecureItem, setSecureItem } from '../utils/secure-storage';
import { invokePayments } from './stripe-internal';

export const SUPPORT_MESSAGE_MAX_LENGTH = 5000;

const GUEST_SESSION_KEY = 'bounty_support_guest_session';
const FUNCTION = 'support-conversations';

/** Where the person opened support from. Mirrors ENTRY_POINTS in supabase/functions/_shared/posthog-support-logic.ts. */
export type SupportEntryPoint =
  | 'help_center'
  | 'job_poster'
  | 'job_hunter'
  | 'hunter_work'
  | 'hunter_payout'
  | 'dispute'
  | 'cancel'
  | 'wallet'
  | 'verification'
  | 'account_status'
  | 'sign_in'
  | 'notification'
  | 'other';

export const SUPPORT_ENTRY_POINTS: readonly SupportEntryPoint[] = [
  'help_center', 'job_poster', 'job_hunter', 'hunter_work', 'hunter_payout', 'dispute', 'cancel',
  'wallet', 'verification', 'account_status', 'sign_in', 'notification', 'other',
];

export function toEntryPoint(value: unknown): SupportEntryPoint {
  return typeof value === 'string' && (SUPPORT_ENTRY_POINTS as readonly string[]).includes(value)
    ? (value as SupportEntryPoint)
    : 'other';
}

export type SupportTicketStatus = 'new' | 'open' | 'pending' | 'on_hold' | 'resolved';

export interface SupportTicket {
  id: string;
  status: SupportTicketStatus | string;
  last_message: string | null;
  last_message_at: string | null;
  message_count: number;
  unread_count: number;
  created_at: string;
}

export interface SupportMessage {
  id: string;
  content: string;
  /** 'customer' is the person using the app; anything else is the Bounty team (a person or PostHog AI). */
  author_type: string;
  author_name: string | null;
  created_at: string;
}

export interface SupportStatus {
  available: boolean;
  mode?: 'identity' | 'guest';
  unread_count?: number;
  ticket_count?: number;
}

export interface SendSupportMessageInput {
  message: string;
  /** null starts a new conversation. */
  ticketId: string | null;
  entryPoint?: SupportEntryPoint;
  bountyId?: string | null;
  /** Guests only, for a new conversation. */
  guestEmail?: string | null;
  guestName?: string | null;
}

export interface SendSupportMessageResult {
  ticket_id: string;
  message_id: string | null;
  status: string | null;
  created_at: string;
  new_ticket: boolean;
}

/** A failure the screens can show and branch on. `message` is always fit to show a customer. */
export class SupportError extends Error {
  constructor(
    public code:
      | 'network'
      | 'unavailable'
      | 'rate_limited'
      | 'email_required'
      | 'unauthorized'
      | 'not_found'
      | 'invalid_input'
      | 'unknown',
    message: string,
    public status?: number
  ) {
    super(message);
    this.name = 'SupportError';
  }

  /** Worth trying again later without changing anything. */
  get retryable(): boolean {
    return this.code === 'network' || this.code === 'unavailable' || this.code === 'unknown';
  }
}

const FALLBACK_MESSAGES: Record<SupportError['code'], string> = {
  network: 'You seem to be offline. Check your connection and try again.',
  unavailable: 'Support chat is unavailable right now. Please try again shortly.',
  rate_limited: 'You’ve sent a lot of messages in a short time. Please wait a few minutes and try again.',
  email_required: 'Please add an email so we can reply.',
  unauthorized: 'Please sign in again to message support.',
  not_found: 'We couldn’t find that conversation.',
  invalid_input: 'That message couldn’t be sent. Please check it and try again.',
  unknown: 'Something went wrong. Please try again.',
};

/** Turns what invokePayments throws into a SupportError with a customer-safe sentence. */
export function toSupportError(err: unknown): SupportError {
  if (err instanceof SupportError) return err;
  const e = (err ?? {}) as { type?: string; code?: string; status?: number; message?: string };
  if (e.type === 'network_error') return new SupportError('network', FALLBACK_MESSAGES.network);
  const status = typeof e.status === 'number' ? e.status : undefined;
  const code: SupportError['code'] =
    e.code === 'rate_limited' || status === 429
      ? 'rate_limited'
      : e.code === 'email_required'
        ? 'email_required'
        : e.code === 'unauthorized' || status === 401
          ? 'unauthorized'
          : e.code === 'not_found' || status === 404
            ? 'not_found'
            : e.code === 'invalid_input' || status === 400
              ? 'invalid_input'
              : e.code === 'support_unavailable' || e.code === 'upstream_timeout' || e.code === 'upstream_error' || (status !== undefined && status >= 500)
                ? 'unavailable'
                : 'unknown';
  // The server's sentence is written for customers; invokePayments prefixes
  // it with "Request failed (NNN): ", which is not.
  const serverText = typeof e.message === 'string' ? e.message.replace(/^Request failed \(\d+\):\s*/, '').trim() : '';
  const safe = serverText && !/^HTTP \d+$/.test(serverText) && serverText.length < 300 ? serverText : FALLBACK_MESSAGES[code];
  return new SupportError(code, safe, status);
}

function appVersion(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires, global-require
    return require('expo-application').nativeApplicationVersion || null;
  } catch {
    return null;
  }
}

function newUuid(): string {
  const c = globalThis.crypto as { randomUUID?: () => string; getRandomValues?: (a: Uint8Array) => Uint8Array } | undefined;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (typeof c?.getRandomValues === 'function') c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const h = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

let guestSessionPromise: Promise<string> | null = null;

/** This device's guest support session, created on first use and kept in secure storage. */
export function getGuestSessionId(): Promise<string> {
  if (!guestSessionPromise) {
    guestSessionPromise = (async () => {
      try {
        const existing = await getSecureItem(GUEST_SESSION_KEY);
        if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing;
      } catch {
        /* fall through to a new id */
      }
      const id = newUuid();
      try {
        await setSecureItem(GUEST_SESSION_KEY, id);
      } catch {
        /* still usable for this launch */
      }
      return id;
    })();
  }
  return guestSessionPromise;
}

export interface SupportServiceDeps {
  invoke: <T>(subPath: string, options: { body: Record<string, unknown> }) => Promise<T>;
  getGuestSessionId: () => Promise<string>;
  /** True when a Supabase session exists; decides whether guest fields are sent. */
  isSignedIn: () => boolean;
}

export function createSupportService(deps: SupportServiceDeps) {
  async function call<T>(action: string, extra: Record<string, unknown> = {}): Promise<T> {
    const body: Record<string, unknown> = { action, ...extra };
    if (!deps.isSignedIn()) {
      body.guest_session_id = await deps.getGuestSessionId();
      const anon = getAnonymousId();
      if (anon) body.posthog_distinct_id = anon;
    }
    try {
      return await deps.invoke<T>(FUNCTION, { body });
    } catch (err) {
      throw toSupportError(err);
    }
  }

  return {
    /** Whether the chat can be used right now, plus the unread count. Never throws: unknown means unavailable. */
    async status(): Promise<SupportStatus> {
      try {
        const r = await call<{ available?: boolean; mode?: 'identity' | 'guest'; unread_count?: number; ticket_count?: number }>('status');
        return { available: r?.available === true, mode: r?.mode, unread_count: r?.unread_count ?? 0, ticket_count: r?.ticket_count ?? 0 };
      } catch {
        return { available: false };
      }
    },

    async tickets(): Promise<SupportTicket[]> {
      const r = await call<{ tickets?: SupportTicket[] }>('tickets');
      return Array.isArray(r?.tickets) ? r.tickets : [];
    },

    async messages(ticketId: string, after?: string | null): Promise<{ status: string | null; messages: SupportMessage[]; unreadCount: number }> {
      const r = await call<{ status?: string | null; messages?: SupportMessage[]; unread_count?: number }>('messages', {
        ticket_id: ticketId,
        ...(after ? { after } : {}),
      });
      return { status: r?.status ?? null, messages: Array.isArray(r?.messages) ? r.messages : [], unreadCount: r?.unread_count ?? 0 };
    },

    async send(input: SendSupportMessageInput): Promise<SendSupportMessageResult> {
      const message = (input.message || '').trim();
      if (!message) throw new SupportError('invalid_input', 'Please write a message.');
      if (message.length > SUPPORT_MESSAGE_MAX_LENGTH) {
        throw new SupportError('invalid_input', `Please keep your message under ${SUPPORT_MESSAGE_MAX_LENGTH} characters.`);
      }
      return call<SendSupportMessageResult>('send', {
        message,
        ticket_id: input.ticketId,
        entry_point: input.entryPoint ?? 'other',
        bounty_id: input.bountyId ?? null,
        platform: Platform.OS,
        app_version: appVersion(),
        environment: process.env.EXPO_PUBLIC_ENVIRONMENT || 'development',
        session_id: getSessionId(),
        ...(input.guestEmail ? { guest_email: input.guestEmail.trim() } : {}),
        ...(input.guestName ? { guest_name: input.guestName.trim() } : {}),
      });
    },

    async markRead(ticketId: string): Promise<number> {
      const r = await call<{ unread_count?: number }>('read', { ticket_id: ticketId });
      return r?.unread_count ?? 0;
    },
  };
}

export type SupportService = ReturnType<typeof createSupportService>;

let signedIn = false;
/** Kept in step by AuthProvider so a request never waits on getSession() to decide guest vs signed in. */
export function setSupportSignedIn(value: boolean): void {
  signedIn = value;
}

export const supportService: SupportService = createSupportService({
  invoke: (subPath, options) => invokePayments(subPath, { method: 'POST', body: options.body }),
  getGuestSessionId,
  isSignedIn: () => signedIn,
});

/** A message from the Bounty team rather than the person using the app. */
export function isTeamMessage(m: Pick<SupportMessage, 'author_type'>): boolean {
  return m.author_type !== 'customer';
}
