/**
 * PostHog Support: the pure logic shared by support-conversations,
 * support-reply-webhook and poster-web
 * (supabase/functions/_shared/posthog-support-logic.ts).
 *
 * The identity hash is the one thing that keeps one person's support
 * conversations from another's, so it is checked against Node's own HMAC
 * implementation, the reference PostHog's docs give.
 */
import { createHmac, createHash } from 'crypto';
import {
  buildContextFooter,
  classifyUpstreamStatus,
  constantTimeEqual,
  deriveRole,
  describeBountyStatus,
  hmacSha256Hex,
  isTeamReply,
  normalizeAfter,
  normalizeEmail,
  normalizeEntryPoint,
  normalizeMessage,
  normalizeTicketId,
  parseReplyWebhook,
  previewText,
  sanitizeMessages,
  sanitizeTickets,
  sha256Hex,
  shortToken,
  MAX_MESSAGE_LENGTH,
} from '../../supabase/functions/_shared/posthog-support-logic';

const USER = '3f2b1c9e-8d7a-4b6c-9e5f-0a1b2c3d4e5f';
const TICKET = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';

describe('identity hash', () => {
  test('matches Node crypto.createHmac("sha256", secret).update(distinctId).digest("hex")', async () => {
    const secret = 'phs_test_identity_secret_value';
    expect(await hmacSha256Hex(secret, USER)).toBe(createHmac('sha256', secret).update(USER).digest('hex'));
  });

  test('is 64 lowercase hex characters (the pattern PostHog validates)', async () => {
    expect(await hmacSha256Hex('s', USER)).toMatch(/^[0-9a-f]{64}$/);
  });

  test('differs per user and per secret', async () => {
    const a = await hmacSha256Hex('s1', USER);
    expect(await hmacSha256Hex('s1', TICKET)).not.toBe(a);
    expect(await hmacSha256Hex('s2', USER)).not.toBe(a);
  });

  test('sha256Hex matches Node (used to store a guest session without the id)', async () => {
    expect(await sha256Hex(TICKET)).toBe(createHash('sha256').update(TICKET).digest('hex'));
  });
});

describe('constantTimeEqual', () => {
  test('equal strings only', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
    expect(constantTimeEqual('', 'x')).toBe(false);
    expect(constantTimeEqual(undefined as unknown as string, 'x')).toBe(false);
  });
});

describe('input normalisation', () => {
  test('message: trimmed, control characters stripped, newlines kept, length capped', () => {
    expect(normalizeMessage('  hi\u0000 there\nline 2  ')).toEqual({ message: 'hi there\nline 2', error: null });
    expect(normalizeMessage('   ').message).toBeNull();
    expect(normalizeMessage(42).message).toBeNull();
    expect(normalizeMessage('x'.repeat(MAX_MESSAGE_LENGTH + 1)).error).toMatch(/under 5000/);
    expect(normalizeMessage('x'.repeat(MAX_MESSAGE_LENGTH)).message).toHaveLength(MAX_MESSAGE_LENGTH);
  });

  test('email', () => {
    expect(normalizeEmail(' Pat@Example.COM ')).toBe('pat@example.com');
    expect(normalizeEmail('nope')).toBeNull();
    expect(normalizeEmail('a@b')).toBeNull();
    expect(normalizeEmail('<script>@x.com')).toBeNull();
  });

  test('entry point collapses unknown values to other', () => {
    expect(normalizeEntryPoint('dispute')).toBe('dispute');
    expect(normalizeEntryPoint('drop table')).toBe('other');
    expect(normalizeEntryPoint(undefined)).toBe('other');
  });

  test('ticket id must be a uuid before it reaches a URL path', () => {
    expect(normalizeTicketId(TICKET.toUpperCase())).toBe(TICKET);
    expect(normalizeTicketId('../tickets')).toBeNull();
    expect(normalizeTicketId(`${TICKET}/read`)).toBeNull();
  });

  test('after cursor is an ISO time or nothing', () => {
    expect(normalizeAfter('2026-12-02T10:00:00Z')).toBe('2026-12-02T10:00:00.000Z');
    expect(normalizeAfter('yesterday')).toBeNull();
  });

  test('shortToken keeps platform / version strings and refuses anything else', () => {
    expect(shortToken('ios')).toBe('ios');
    expect(shortToken('2.2.4')).toBe('2.2.4');
    expect(shortToken('a b')).toBeNull();
    expect(shortToken('x'.repeat(50), 16)).toBe('x'.repeat(16));
  });
});

describe('context the team sees on a new ticket', () => {
  test('job line with status, relation and id, then the device', () => {
    const footer = buildContextFooter({
      entryPoint: 'dispute',
      role: 'poster',
      platform: 'ios',
      appVersion: '2.2.4',
      environment: 'production',
      bounty: { id: TICKET, title: '  Mount a   TV  ', status: 'in_progress', relation: 'poster', disputeOpen: true },
    });
    expect(footer).toBe(`\n\n---\nJob: "Mount a TV" · in progress, dispute open · poster · id ${TICKET}\nSent from ios v2.2.4`);
  });

  test('a non-production ticket names its environment (one PostHog project for all)', () => {
    expect(
      buildContextFooter({ entryPoint: 'other', role: 'unknown', platform: 'android', appVersion: '2.2.4', environment: 'staging', bounty: null })
    ).toBe('\n\n---\nSent from android v2.2.4 (staging)');
  });

  test('nothing to add, nothing appended', () => {
    expect(
      buildContextFooter({ entryPoint: 'other', role: 'unknown', platform: null, appVersion: null, environment: null, bounty: null })
    ).toBe('');
  });

  test('statuses read as words; unknown ones pass through', () => {
    expect(describeBountyStatus('cancellation_requested', false)).toBe('cancellation requested');
    expect(describeBountyStatus('weird', false)).toBe('weird');
    expect(describeBountyStatus(null, false)).toBe('unknown');
  });

  test('role from what the person has done, then what they said', () => {
    expect(deriveRole('hunter', true, true)).toBe('poster_and_hunter');
    expect(deriveRole('hunter', true, false)).toBe('poster');
    expect(deriveRole('poster', false, true)).toBe('hunter');
    expect(deriveRole('hunter', false, false)).toBe('hunter');
    expect(deriveRole(null, false, false)).toBe('unknown');
  });
});

describe('what reaches the device', () => {
  test('private notes never do', () => {
    const out = sanitizeMessages([
      { id: 'm1', content: 'Hi', author_type: 'customer', created_at: '2026-12-02T10:00:00Z', is_private: false },
      { id: 'm2', content: 'internal: refund?', author_type: 'support', created_at: '2026-12-02T10:01:00Z', is_private: true },
      { id: 'm3', content: 'We are on it', author_type: 'support', author_name: 'Sam', created_at: '2026-12-02T10:02:00Z' },
      { content: 'no id' },
      null,
    ]);
    expect(out.map((m) => m.id)).toEqual(['m1', 'm3']);
    expect(out[1]).toEqual({ id: 'm3', content: 'We are on it', author_type: 'support', author_name: 'Sam', created_at: '2026-12-02T10:02:00Z' });
  });

  test('tickets keep only the listed fields', () => {
    expect(
      sanitizeTickets({ count: 1, results: [{ id: TICKET, status: 'pending', unread_count: 2, message_count: 3, created_at: 'c', secret: 'x' }] })
    ).toEqual([{ id: TICKET, status: 'pending', last_message: null, last_message_at: null, message_count: 3, unread_count: 2, created_at: 'c' }]);
    expect(sanitizeTickets(null)).toEqual([]);
  });

  test('upstream refusals become fixed customer sentences', () => {
    expect(classifyUpstreamStatus(403)).toMatchObject({ status: 503, code: 'support_unavailable' });
    expect(classifyUpstreamStatus(401).code).toBe('support_unavailable');
    expect(classifyUpstreamStatus(429)).toMatchObject({ status: 429, code: 'rate_limited' });
    expect(classifyUpstreamStatus(404).code).toBe('not_found');
    expect(classifyUpstreamStatus(500)).toMatchObject({ status: 502, code: 'upstream_error' });
  });
});

describe('team reply webhook payload', () => {
  test('flat body', () => {
    expect(
      parseReplyWebhook({ ticket_id: TICKET, message_id: 'f0e1d2c3-b4a5-4968-8776-655443322110', message_content: '**Hi!** We refunded [your card](https://x).', author_type: 'team' })
    ).toEqual({ ticketId: TICKET, messageId: 'f0e1d2c3-b4a5-4968-8776-655443322110', preview: 'Hi! We refunded your card.', authorType: 'team' });
  });

  test('PostHog event wrapper', () => {
    expect(parseReplyWebhook({ event: { properties: { ticket_id: TICKET, message_id: 'm-1' } } })).toMatchObject({ ticketId: TICKET, messageId: 'm-1' });
  });

  test('refuses a message id that could alter a PostgREST filter', () => {
    expect(parseReplyWebhook({ ticket_id: TICKET, message_id: 'x,status.eq.resolved' })).toBeNull();
    expect(parseReplyWebhook({ ticket_id: TICKET, message_id: 'a)' })).toBeNull();
  });

  test('refuses a missing or malformed ticket id', () => {
    expect(parseReplyWebhook({ ticket_id: 'nope', message_id: 'm' })).toBeNull();
    expect(parseReplyWebhook(null)).toBeNull();
  });

  test('only team and AI replies notify the customer', () => {
    expect(isTeamReply('team')).toBe(true);
    expect(isTeamReply('support')).toBe(true);
    expect(isTeamReply('AI')).toBe(true);
    expect(isTeamReply(null)).toBe(true);
    expect(isTeamReply('customer')).toBe(false);
  });

  test('preview is one line, cut at a word', () => {
    const long = 'word '.repeat(60);
    const p = previewText(long, 40);
    expect(p.endsWith('…')).toBe(true);
    expect(p.length).toBeLessThanOrEqual(41);
    expect(previewText('a\n\n  b')).toBe('a b');
  });
});
