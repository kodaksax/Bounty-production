/**
 * admin_bounty_case / admin_bounty_communications mapping (OPS-09, OPS-04).
 * Every stage the app can be in has an admin label, a section the server
 * couldn't read stays "unavailable" (never 0 or empty), and a hard-deleted
 * job maps to the read-only shape.
 */
jest.mock('../../../lib/supabase', () => ({ supabase: {}, isSupabaseConfigured: true }));

import {
  ADMIN_STAGE_LABELS,
  actorKindLabel,
  mapBountyCase,
  mapBountyCommunications,
  stageLabel,
} from '../../../lib/admin/bountyCaseClient';
import type { StageKey } from '../../../lib/utils/stage-copy-types';

const ALL_STAGES: StageKey[] = [
  'posted', 'choosing', 'payment_confirming', 'not_chosen', 'hired', 'working', 'silent',
  'change_requested', 'reviewing', 'paying', 'releasing', 'finished', 'paused', 'cancel_requested',
  'deadline_passed', 'closed',
];

const LIVE = {
  found: true,
  deleted: false,
  bounty: { id: 'b1', title: 'Fix a fence', status: 'open', amount: 40, is_for_honor: false, funding_mode: 'at_accept', poster_id: 'p1' },
  class: 'external',
  payment_type: 'pays_at_hire',
  stage: { key: 'choosing', waiting_on: 'poster', since: '2026-12-07T01:00:00Z', hours: 100.2, inputs: { pending_offers: 3 } },
  people: { poster: { id: 'p1', username: 'pat', account_status: 'active' }, helper: null },
  money: {
    financial_status: 'unfunded', hold_reason: null, escrow: 0, released: 0, refunded: 0, fee: 0, held: 0,
    stripe_confirmed: false, webhook_events: 0, pending_ledger_count: 0, adjustment_count: 0, adjustment_amount: null,
    transaction_count: 0, v2_payments: null,
  },
  offers: [1, 2, 3].map((n) => ({
    id: `r${n}`, helper_id: `h${n}`, helper_name: `helper${n}`,
    id_check: { stripe_identity_status: 'unstarted', id_verification_status: 'unverified' },
    distance_mi: 3, is_far: false, offered_at: '2026-12-07T01:00:00Z', poster_interacted_at: null,
    status: 'pending', rejection_source: null, expires_at: '2026-12-10T01:00:00Z', outcome: 'past_expiry_still_open',
  })),
  offer_policy: { expiry_hours: 72, interacted_expiry_hours: 168, lifecycle_enabled_at: '2026-09-17T00:00:00Z' },
  work: [{ id: 's1', status: 'pending', proof_items: '[{"url":"https://x.test/a.jpg","name":"a.jpg"}]' }],
  cancellations: { unavailable: true, error: 'boom' },
  disputes: [],
  open_dispute_id: null,
  review_items: [{ id: 'q1', kind: 'submission', status: 'open', opened_at: '2026-12-01T00:00:00Z', due_at: null }],
  integrity: [{ code: 'open_with_helper', note: 'Open for offers, but a helper is already recorded as hired.' }],
};

describe('bountyCaseClient mapping', () => {
  it('labels every StageKey', () => {
    for (const key of ALL_STAGES) {
      expect(ADMIN_STAGE_LABELS[key]).toBeTruthy();
      expect(stageLabel(key)).not.toBe('Unknown stage');
    }
    expect(stageLabel('choosing')).toBe('Choosing a helper');
    expect(stageLabel('nonsense')).toBe('Unknown stage');
  });

  it('maps a live case: stage, offers never opened, parsed proof, review due date', () => {
    const c = mapBountyCase(LIVE);
    if (!c || c.kind !== 'live') throw new Error('expected live');
    expect(c.stage).toMatchObject({ key: 'choosing', waitingOn: 'poster', hours: 100.2 });
    expect(c.paymentType).toBe('pays_at_hire');
    if (c.offers === 'unavailable') throw new Error('offers');
    expect(c.offers).toHaveLength(3);
    expect(c.offers.every((o) => o.posterInteractedAt === null && o.outcome === 'past_expiry_still_open')).toBe(true);
    expect(c.offers[0].idCheck).toBe('unverified');
    if (c.work === 'unavailable') throw new Error('work');
    expect(c.work[0].proofItems).toEqual([{ label: 'a.jpg', url: 'https://x.test/a.jpg' }]);
    if (c.reviewItems === 'unavailable') throw new Error('reviews');
    expect(c.reviewItems[0].dueAt).toBeNull();
    expect(c.integrity).toHaveLength(1);
  });

  it('keeps a failed section as unavailable, never as empty', () => {
    const c = mapBountyCase(LIVE);
    if (!c || c.kind !== 'live') throw new Error('expected live');
    expect(c.cancellations).toBe('unavailable');
    const m = mapBountyCase({ ...LIVE, money: { unavailable: true }, offers: { unavailable: true } });
    if (!m || m.kind !== 'live') throw new Error('expected live');
    expect(m.money).toBe('unavailable');
    expect(m.offers).toBe('unavailable');
  });

  it('maps a hard-deleted job and a missing one', () => {
    const d = mapBountyCase({
      found: true,
      deleted: true,
      bounty: { id: 'b9', title: 'Gone', amount: 15, is_for_honor: false, poster_id: 'p1', last_status: 'open' },
      deletion: { at: '2026-12-10T00:00:00Z', actor_id: 'p1', actor_kind: 'poster', by_poster: true },
      poster: { id: 'p1', username: 'pat' },
      event_count: 4,
      offer_count: 2,
    });
    expect(d).toMatchObject({ kind: 'deleted', posterName: 'pat', eventCount: 4, offerCount: 2 });
    expect(mapBountyCase({ found: false })).toBeNull();
  });

  it('communications carry counts and delivery, and no text fields', () => {
    const c = mapBountyCommunications({
      chat: { conversations: 1, by_side: { helper: { messages: 1, automated: 2, last_message_at: '2026-12-11T00:00:00Z' } } },
      notifications: [{ id: 'n1', type: 'message', recipient_role: 'poster', created_at: '2026-12-11T00:00:00Z', read: false }],
      outbox: [{ id: 'o1', type: 'verify', recipient_roles: ['helper'], status: 'pending', attempts: 0, created_at: '2026-12-11T00:00:00Z' }],
      reminders: [],
      push_tokens: { unavailable: true },
      thread_read: { available: false, reason: 'Needs the break-glass decision.' },
    });
    if (c.chat === 'unavailable') throw new Error('chat');
    expect(c.chat.bySide.helper).toMatchObject({ messages: 1, automated: 2 });
    expect(c.pushTokens).toBe('unavailable');
    expect(c.threadRead.available).toBe(false);
    expect(JSON.stringify(c)).not.toMatch(/"(text|body|title)"/);
  });

  it('names who changed a status', () => {
    expect(actorKindLabel('admin')).toBe('by an admin');
    expect(actorKindLabel('system')).toBe('by the system');
    expect(actorKindLabel('unattributed')).toMatch(/not recorded/);
    expect(actorKindLabel(undefined)).toBeNull();
  });
});
