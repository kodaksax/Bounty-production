/**
 * Server-side payment_blocked (funnel report fixes, 2026-12-03): webhooks
 * `payment_intent.payment_failed` sends it when Stripe Radar blocked the
 * charge. Pins the payload, the flow mapping from metadata.purpose, the
 * deterministic uuid + timestamp (PostHog merges a redelivery only when both
 * match), and that no card fingerprint, last4, ZIP or address leaves. The
 * Deno handler can't be imported by jest, so its call site is pinned by
 * source contract.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  buildPaymentBlockedEvent,
  PAYMENT_BLOCKED_EVENT_SOURCE,
  paymentFlowFromMetadata,
  sendPaymentBlockedEvent,
} from '../../supabase/functions/_shared/payment-blocked-event';
import { deterministicEventUuid } from '../../supabase/functions/_shared/web-marketplace-events';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../../', p), 'utf8');

const USER = '6f1c2b0a-0000-4000-8000-000000000001';

const intent = (metadata: Record<string, string>) => ({
  id: 'pi_1Blocked',
  amount: 2500,
  currency: 'USD',
  metadata: { user_id: USER, ...metadata },
  latest_charge: 'ch_1Blocked',
});

// A charge the way Stripe returns it, card details included, so the test
// proves they are dropped rather than never present.
const blockedCharge = {
  id: 'ch_1Blocked',
  outcome: {
    type: 'blocked',
    reason: 'highest_risk_level',
    risk_level: 'highest',
    risk_score: 91,
    rule: { id: 'block_if_high_risk', action: 'block', predicate: ':risk_level: = "highest"' },
    seller_message: 'Stripe blocked this payment as too risky.',
  },
  billing_details: { address: { postal_code: '94107', line1: '1 Main St' }, email: 'payer@example.com' },
  payment_method_details: {
    type: 'card',
    card: {
      fingerprint: 'FpRiNtAbC123',
      last4: '4242',
      exp_month: 4,
      exp_year: 2030,
      brand: 'visa',
      checks: { address_postal_code_check: 'fail' },
      wallet: { type: 'apple_pay', apple_pay: {} },
    },
  },
};

describe('paymentFlowFromMetadata', () => {
  it.each([
    [{ purpose: 'wallet_deposit' }, 'wallet_deposit'],
    // Accept funding charges with purpose wallet_deposit; request_id tells it apart.
    [{ purpose: 'wallet_deposit', request_id: 'req_1', bounty_id: 'b1' }, 'accept_funding'],
    [{ purpose: 'bounty_escrow' }, 'bounty_publish'],
    [{ purpose: 'bounty_escrow_v3' }, 'bounty_publish'],
    [{ purpose: 'bounty_escrow_checkout' }, 'bounty_publish'],
    [{ purpose: 'something_new' }, 'unknown'],
    [{}, 'unknown'],
  ])('%j → %s', (metadata, flow) => {
    expect(paymentFlowFromMetadata(metadata)).toBe(flow);
  });
});

describe('buildPaymentBlockedEvent', () => {
  it('builds the event from a Radar-blocked charge', async () => {
    const event = await buildPaymentBlockedEvent({
      paymentIntent: intent({ purpose: 'wallet_deposit', request_id: 'req_9' }),
      charge: blockedCharge,
      stripeEventCreated: 1_764_720_000,
    });

    expect(event).toEqual({
      event: 'payment_blocked',
      distinct_id: USER,
      uuid: await deterministicEventUuid('payment_blocked:ch_1Blocked'),
      timestamp: new Date(1_764_720_000 * 1000).toISOString(),
      properties: {
        flow: 'accept_funding',
        purpose: 'wallet_deposit',
        amount: 25,
        currency: 'usd',
        radar_rule: 'block_if_high_risk',
        risk_level: 'highest',
        outcome_reason: 'highest_risk_level',
        payment_method_type: 'card',
        wallet: 'apple_pay',
        payment_intent_id: 'pi_1Blocked',
        charge_id: 'ch_1Blocked',
        platform: 'server',
        source: PAYMENT_BLOCKED_EVENT_SOURCE,
      },
    });
    expect(PAYMENT_BLOCKED_EVENT_SOURCE).toBe('stripe_webhook');
  });

  it('never sends a card fingerprint, last4, ZIP, address, email, rule predicate or seller message', async () => {
    const event = await buildPaymentBlockedEvent({
      paymentIntent: intent({ purpose: 'wallet_deposit' }),
      charge: blockedCharge,
    });
    const json = JSON.stringify(event);
    for (const secret of [
      'FpRiNtAbC123',
      '4242',
      '94107',
      '1 Main St',
      'payer@example.com',
      'fingerprint',
      'last4',
      'postal_code',
      'risk_level: =',
      'Stripe blocked this payment',
      '2030',
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it('reads a rule given as a bare id', async () => {
    const event = await buildPaymentBlockedEvent({
      paymentIntent: intent({ purpose: 'bounty_escrow' }),
      charge: { ...blockedCharge, outcome: { ...blockedCharge.outcome, rule: 'rule_custom_1' } },
    });
    expect(event?.properties).toMatchObject({ radar_rule: 'rule_custom_1', flow: 'bounty_publish' });
  });

  it('is the same event on a redelivery (same uuid and timestamp)', async () => {
    const args = {
      paymentIntent: intent({ purpose: 'wallet_deposit' }),
      charge: blockedCharge,
      stripeEventCreated: 1_764_720_000,
    };
    expect(await buildPaymentBlockedEvent(args)).toEqual(await buildPaymentBlockedEvent(args));
  });

  it('sends nothing for a decline that was not a Radar block', async () => {
    for (const type of ['issuer_declined', 'invalid', 'manual_review', 'authorized', undefined]) {
      expect(
        await buildPaymentBlockedEvent({
          paymentIntent: intent({ purpose: 'wallet_deposit' }),
          charge: { ...blockedCharge, outcome: { ...blockedCharge.outcome, type } },
        })
      ).toBeNull();
    }
  });

  it('sends nothing without a payer or a charge', async () => {
    const noUser = { ...intent({ purpose: 'wallet_deposit' }), metadata: { purpose: 'wallet_deposit' } };
    expect(await buildPaymentBlockedEvent({ paymentIntent: noUser, charge: blockedCharge })).toBeNull();
    expect(
      await buildPaymentBlockedEvent({ paymentIntent: intent({ purpose: 'wallet_deposit' }), charge: null })
    ).toBeNull();
  });
});

describe('sendPaymentBlockedEvent', () => {
  it('loads the latest charge and sends one event', async () => {
    const send = jest.fn();
    const retrieveCharge = jest.fn().mockResolvedValue(blockedCharge);
    const result = await sendPaymentBlockedEvent({
      paymentIntent: intent({ purpose: 'wallet_deposit' }),
      stripeEventCreated: 1_764_720_000,
      retrieveCharge,
      send,
    });
    expect(result).toBe('sent');
    expect(retrieveCharge).toHaveBeenCalledWith('ch_1Blocked');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ event: 'payment_blocked' });
  });

  it('skips without a Stripe call when the intent has no payer or no charge', async () => {
    const retrieveCharge = jest.fn();
    const send = jest.fn();
    expect(
      await sendPaymentBlockedEvent({
        paymentIntent: { ...intent({}), metadata: {} },
        retrieveCharge,
        send,
      })
    ).toBe('skipped');
    expect(
      await sendPaymentBlockedEvent({
        paymentIntent: { ...intent({ purpose: 'wallet_deposit' }), latest_charge: null },
        retrieveCharge,
        send,
      })
    ).toBe('skipped');
    expect(retrieveCharge).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('never throws: a failed charge lookup or send is swallowed', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    expect(
      await sendPaymentBlockedEvent({
        paymentIntent: intent({ purpose: 'wallet_deposit' }),
        retrieveCharge: jest.fn().mockRejectedValue(new Error('stripe down')),
        send: jest.fn(),
      })
    ).toBe('error');
    expect(
      await sendPaymentBlockedEvent({
        paymentIntent: intent({ purpose: 'wallet_deposit' }),
        retrieveCharge: jest.fn().mockResolvedValue(blockedCharge),
        send: () => {
          throw new Error('capture failed');
        },
      })
    ).toBe('error');
    warn.mockRestore();
  });
});

describe('webhooks call site (source contract)', () => {
  const src = read('supabase/functions/webhooks/index.ts');
  const start = src.indexOf("case 'payment_intent.payment_failed': {");
  const end = src.indexOf("case 'payment_intent.requires_action':", start);
  const branch = src.slice(start, end);

  it('sends payment_blocked from the payment_intent.payment_failed branch', () => {
    expect(start).toBeGreaterThan(-1);
    expect(branch).toContain('await sendPaymentBlockedEvent({');
    expect(branch).toContain('stripeEventCreated: event.created');
    expect(branch).toContain('retrieveCharge: chargeId => stripe.charges.retrieve(chargeId)');
    expect(branch).toContain('send: sendServerEvent');
  });

  it('sends it after the ledger work, so analytics cannot change the 200', () => {
    expect(branch.indexOf('sendPaymentBlockedEvent')).toBeGreaterThan(
      branch.indexOf(".from('stripe_events')")
    );
  });
});
