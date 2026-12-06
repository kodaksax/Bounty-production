/**
 * lib/services/support-service: the app's client for the support-conversations
 * edge function (PostHog Support).
 *
 * What matters here: a signed-in request never carries a guest session (the
 * server must decide ownership from the access token alone), errors reach the
 * screen as sentences fit for a customer, and nothing is sent for an empty or
 * oversized message.
 */
jest.mock('../../lib/services/stripe-internal', () => ({ invokePayments: jest.fn() }));
jest.mock('../../lib/posthog', () => ({
  getAnonymousId: () => '0f1e2d3c-4b5a-4968-8776-655443322110',
  getSessionId: () => 'sess-1234abcd',
}));
jest.mock('../../lib/utils/secure-storage', () => ({ getSecureItem: jest.fn(), setSecureItem: jest.fn() }));

import { createSupportService, SupportError, toSupportError } from '../../lib/services/support-service';

const GUEST = '11111111-2222-4333-8444-555555555555';

function make(signedIn: boolean, invoke = jest.fn().mockResolvedValue({ ok: true })) {
  const service = createSupportService({
    invoke,
    getGuestSessionId: async () => GUEST,
    isSignedIn: () => signedIn,
  });
  return { service, invoke };
}

describe('who the request says you are', () => {
  test('signed in: no guest session and no device id in the body', async () => {
    const { service, invoke } = make(true);
    await service.tickets();
    const body = invoke.mock.calls[0][1].body;
    expect(invoke.mock.calls[0][0]).toBe('support-conversations');
    expect(body).toEqual({ action: 'tickets' });
  });

  test('signed out: the device guest session and PostHog anonymous id', async () => {
    const { service, invoke } = make(false);
    await service.tickets();
    expect(invoke.mock.calls[0][1].body).toEqual({
      action: 'tickets',
      guest_session_id: GUEST,
      posthog_distinct_id: '0f1e2d3c-4b5a-4968-8776-655443322110',
    });
  });
});

describe('send', () => {
  test('carries the entry point, job, platform and PostHog session', async () => {
    const { service, invoke } = make(true, jest.fn().mockResolvedValue({ ticket_id: 't', new_ticket: true }));
    await service.send({ message: '  Payment stuck  ', ticketId: null, entryPoint: 'hunter_payout', bountyId: 'b-1' });
    expect(invoke.mock.calls[0][1].body).toMatchObject({
      action: 'send',
      message: 'Payment stuck',
      ticket_id: null,
      entry_point: 'hunter_payout',
      bounty_id: 'b-1',
      session_id: 'sess-1234abcd',
    });
    expect(invoke.mock.calls[0][1].body).not.toHaveProperty('guest_email');
  });

  test('guest email and name only when given', async () => {
    const { service, invoke } = make(false, jest.fn().mockResolvedValue({}));
    await service.send({ message: 'Locked out', ticketId: null, guestEmail: ' me@x.com ', guestName: 'Pat' });
    expect(invoke.mock.calls[0][1].body).toMatchObject({ guest_email: 'me@x.com', guest_name: 'Pat', guest_session_id: GUEST });
  });

  test('empty or oversized messages never leave the device', async () => {
    const { service, invoke } = make(true);
    await expect(service.send({ message: '   ', ticketId: null })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(service.send({ message: 'x'.repeat(5001), ticketId: null })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('status never throws', () => {
  test('a failure reads as unavailable, so the screens fall back to the email form', async () => {
    const { service } = make(true, jest.fn().mockRejectedValue({ type: 'network_error', code: 'NETWORK_ERROR' }));
    await expect(service.status()).resolves.toEqual({ available: false });
  });

  test('passes availability, mode and unread through', async () => {
    const { service } = make(true, jest.fn().mockResolvedValue({ available: true, mode: 'identity', unread_count: 2, ticket_count: 3 }));
    await expect(service.status()).resolves.toEqual({ available: true, mode: 'identity', unread_count: 2, ticket_count: 3 });
  });
});

describe('errors as the screens see them', () => {
  test('offline', () => {
    const e = toSupportError({ type: 'network_error', code: 'NETWORK_ERROR', message: 'fetch failed' });
    expect(e.code).toBe('network');
    expect(e.retryable).toBe(true);
    expect(e.message).toMatch(/offline/);
  });

  test('server sentence kept, invokePayments prefix dropped', () => {
    const e = toSupportError({ type: 'api_error', code: 'rate_limited', status: 429, message: 'Request failed (429): Please wait a few minutes.' });
    expect(e).toBeInstanceOf(SupportError);
    expect(e.code).toBe('rate_limited');
    expect(e.message).toBe('Please wait a few minutes.');
    expect(e.retryable).toBe(false);
  });

  test('bare HTTP status gets a fixed sentence', () => {
    const e = toSupportError({ type: 'api_error', code: '503', status: 503, message: 'Request failed (503): HTTP 503' });
    expect(e.code).toBe('unavailable');
    expect(e.message).toMatch(/unavailable/);
  });

  test('codes map', () => {
    expect(toSupportError({ type: 'api_error', code: 'email_required', status: 400, message: 'x' }).code).toBe('email_required');
    expect(toSupportError({ type: 'api_error', code: 'unauthorized', status: 401, message: 'x' }).code).toBe('unauthorized');
    expect(toSupportError({ type: 'api_error', code: 'not_found', status: 404, message: 'x' }).code).toBe('not_found');
  });
});
