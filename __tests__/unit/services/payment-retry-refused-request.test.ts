/**
 * A request our payments function refuses (4xx) is not resent. invokePayments
 * reports every non-2xx as type 'api_error', which used to be classed as a
 * retryable server error: one $0.30 top-up reached the server four times.
 */
import { parsePaymentError, withPaymentRetry } from '../../../lib/services/payment-error-handler';
import { MIN_TOP_UP_MESSAGE, toCents, validateTopUpAmount } from '../../../lib/utils/bounty-validation';

// The exact error invokePayments throws for the 400 the user hit.
const refused = (status: number) => ({
  type: 'api_error',
  code: status === 400 ? 'invalid_amount' : String(status),
  status,
  message: `Request failed (${status}): Invalid amount. Must be an integer number of cents and at least 50 cents.`,
});

const fast = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 1 };

test('400 invalid_amount is sent once', async () => {
  const op = jest.fn().mockRejectedValue(refused(400));
  await expect(withPaymentRetry(op, fast)).rejects.toMatchObject({ status: 400 });
  expect(op).toHaveBeenCalledTimes(1);
});

test.each([400, 403, 404, 422])('%i is not retryable', status => {
  expect(parsePaymentError(refused(status)).retryable).toBe(false);
});

test.each([401, 408, 429, 500, 502, 503])('%i is still retryable', status => {
  expect(parsePaymentError(refused(status)).retryable).toBe(true);
});

test('a network error with no status is still retried', async () => {
  const op = jest
    .fn()
    .mockRejectedValueOnce({ type: 'network_error', message: 'Network request failed' })
    .mockResolvedValue('ok');
  await expect(withPaymentRetry(op, fast)).resolves.toBe('ok');
  expect(op).toHaveBeenCalledTimes(2);
});

describe('validateTopUpAmount', () => {
  test.each([0.3, 0.49, 0, -5])('$%p is under the minimum', amount => {
    expect(validateTopUpAmount(amount)).toBe(MIN_TOP_UP_MESSAGE);
  });

  test.each([0.5, 0.51, 20, 19.99])('$%p is allowed', amount => {
    expect(validateTopUpAmount(amount)).toBeNull();
  });

  test('NaN asks for a valid amount', () => {
    expect(validateTopUpAmount(Number.NaN)).toBe('Please enter a valid amount.');
  });

  test('agrees with toCents at the boundary', () => {
    expect(toCents(0.5)).toBe(50);
    expect(validateTopUpAmount(0.1 + 0.4)).toBeNull();
  });
});
