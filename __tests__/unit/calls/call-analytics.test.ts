/** lib/calls/call-analytics.ts: usage events carry no phone number. */
const mockCapture = jest.fn();
jest.mock('lib/posthog', () => ({ capture: (...a: unknown[]) => mockCapture(...a) }));

import { hoursSinceHire, trackPhoneVerification } from '../../../lib/calls/call-analytics';

it.each([
  [null, null],
  ['not a date', null],
  ['2026-12-21T10:00:00Z', 2],
  ['2026-12-21T13:00:00Z', 0], // a phone clock running behind
])('hours since a hire at %s', (hiredAt, hours) => {
  expect(hoursSinceHire(hiredAt, Date.parse('2026-12-21T12:59:00Z'))).toBe(hours);
});

it("never sends the provider's sentence, which could quote the number", () => {
  trackPhoneVerification('settings', 'code_request_failed', 'Invalid phone number +19495550123');
  trackPhoneVerification('call_sheet', 'code_request_failed', 'sms_unavailable');
  expect(mockCapture.mock.calls.map(([, p]) => p.verification_error)).toEqual(['other', 'sms_unavailable']);
  expect(JSON.stringify(mockCapture.mock.calls)).not.toContain('9495550123');
});
