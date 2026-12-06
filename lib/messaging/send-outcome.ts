/**
 * What a messageService.sendMessage result means for the person sending.
 *
 * sendMessage resolves, rather than throws, in two cases that are not a
 * delivered message: a message it refused (`error`, e.g. empty or too long)
 * and one it queued on this device because there was no connection (a
 * `temp-` id with status 'sending'). Only 'sent' may be shown as sent.
 */
import type { Message } from '../types';

export type SendOutcome =
  | { kind: 'sent' }
  | { kind: 'queued' }
  | { kind: 'failed'; reason: string | null };

export function sendOutcome(
  result: { message?: Partial<Message> | null; error?: string | null } | null | undefined
): SendOutcome {
  if (!result) return { kind: 'failed', reason: null };
  if (result.error) return { kind: 'failed', reason: result.error };
  const message = result.message;
  if (!message || !message.id) return { kind: 'failed', reason: null };
  if (message.status === 'sending' || String(message.id).startsWith('temp-')) return { kind: 'queued' };
  if (message.status === 'failed') return { kind: 'failed', reason: null };
  return { kind: 'sent' };
}
