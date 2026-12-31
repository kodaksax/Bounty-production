import { normalizeError } from '../../../lib/utils/app-error';

const rpc = jest.fn().mockResolvedValue({ data: null, error: null });
jest.mock('../../../lib/supabase', () => ({ supabase: { rpc: (...args: unknown[]) => rpc(...args) } }));

const captureException = jest.fn();
jest.mock('../../../lib/posthog', () => ({ captureException: (...args: unknown[]) => captureException(...args) }));

// eslint-disable-next-line import/first
import {
  buildErrorReport,
  normalizeLogMessage,
  priorityOf,
  reportError,
  reportLoggedError,
  takeReportSlot,
} from '../../../lib/services/monitoring';

function withNodeEnv(value: string, fn: () => void) {
  const previous = process.env.NODE_ENV;
  (process.env as Record<string, string | undefined>).NODE_ENV = value;
  try {
    fn();
  } finally {
    process.env.NODE_ENV = previous;
  }
}

describe('buildErrorReport', () => {
  it('produces a redacted, structured client_logs row', () => {
    const err = normalizeError(
      { type: 'network_error', code: 'TIMEOUT', message: 'timed out for jane@example.com' },
      { kind: 'payment', operation: 'wallet.withdraw', workflow: 'withdrawal', metadata: { access_token: 'abc', amount_cents: 500 } }
    );
    const report = buildErrorReport(err, { screen: 'withdraw-with-bank', recovery: 'status_check_offered' });
    expect(report.level).toBe('error');
    expect(report.message).toBe('[P0] withdrawal.wallet.withdraw outcome_unknown');
    expect(report.metadata).toMatchObject({
      schema: 'app_error_v1',
      code: 'outcome_unknown',
      category: 'payment',
      severity: 'critical',
      priority: 'P0',
      outcome: 'unknown',
      screen: 'withdraw-with-bank',
      recovery: 'status_check_offered',
      correlation_id: err.correlationId,
      context: { access_token: '[redacted]', amount_cents: 500 },
    });
    expect(JSON.stringify(report.metadata)).not.toContain('jane@example.com');
  });

  it('maps severity to operational priority', () => {
    expect(priorityOf({ severity: 'critical' })).toBe('P0');
    expect(priorityOf({ severity: 'error' })).toBe('P1');
    expect(priorityOf({ severity: 'warning' })).toBe('P2');
    expect(priorityOf({ severity: 'info' })).toBe('P3');
  });
});

describe('takeReportSlot', () => {
  it('suppresses identical reports inside the window and counts them', () => {
    const err = normalizeError(new Error('x'), { operation: 'dedupe.test' });
    const t0 = 1_000_000;
    expect(takeReportSlot(err, t0)).toBe(0);
    expect(takeReportSlot(err, t0 + 1_000)).toBe(-1);
    expect(takeReportSlot(err, t0 + 2_000)).toBe(-1);
    expect(takeReportSlot(err, t0 + 31_000)).toBe(2);
  });
});

describe('reportError', () => {
  beforeEach(() => {
    rpc.mockClear();
    captureException.mockClear();
  });

  it('writes errors to client_logs and PostHog with one correlation id', () => {
    const err = normalizeError({ status: 500, message: 'Internal Server Error' }, { operation: 'report.server', workflow: 'bounty' });
    withNodeEnv('production', () => reportError(err, { screen: 'test' }));
    expect(rpc).toHaveBeenCalledWith(
      'write_client_log',
      expect.objectContaining({
        p_level: 'error',
        p_metadata: expect.objectContaining({ correlation_id: err.correlationId, code: err.code }),
      })
    );
    expect(captureException).toHaveBeenCalledWith(
      expect.any(Error),
      expect.objectContaining({ correlation_id: err.correlationId, handled: true })
    );
  });

  it('logs warnings without paging PostHog', () => {
    const err = normalizeError({ type: 'card_error', code: 'card_declined' }, { kind: 'payment', operation: 'report.decline' });
    withNodeEnv('production', () => reportError(err));
    expect(rpc).toHaveBeenCalledWith('write_client_log', expect.objectContaining({ p_level: 'warn' }));
    expect(captureException).not.toHaveBeenCalled();
  });

  it('keeps cancellations and validation errors out of remote logs', () => {
    withNodeEnv('production', () => {
      reportError(normalizeError({ code: 'Canceled' }, { operation: 'report.cancel' }));
      reportError(normalizeError({ status: 400, type: 'validation', message: 'Title is required' }, { operation: 'report.validation' }));
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(captureException).not.toHaveBeenCalled();
  });

  it('never throws when the sinks fail', () => {
    rpc.mockImplementationOnce(() => {
      throw new Error('rpc down');
    });
    captureException.mockImplementationOnce(() => {
      throw new Error('posthog down');
    });
    const err = normalizeError({ status: 503, message: 'down' }, { operation: 'report.sinkfail' });
    expect(() => withNodeEnv('production', () => reportError(err))).not.toThrow();
  });
});

describe('reportLoggedError (logger bridge)', () => {
  beforeEach(() => {
    rpc.mockClear();
    captureException.mockClear();
  });

  it('groups by message with ids and numbers removed', () => {
    expect(normalizeLogMessage('Error fetching bounty 123e4567-e89b-12d3-a456-426614174000 attempt 3')).toBe(
      'Error fetching bounty <id> attempt <n>'
    );
  });

  it('records logger.error as a P2 row without paging PostHog', () => {
    withNodeEnv('production', () =>
      reportLoggedError('error', 'Error updating profile 42', { error: new Error('boom'), phone: '+15551234567' })
    );
    expect(rpc).toHaveBeenCalledWith(
      'write_client_log',
      expect.objectContaining({
        p_level: 'warn',
        p_metadata: expect.objectContaining({ priority: 'P2', workflow: 'log', operation: 'Error updating profile <n>' }),
      })
    );
    expect(JSON.stringify(rpc.mock.calls[0])).not.toContain('5551234567');
    expect(captureException).not.toHaveBeenCalled();
  });

  it('records logger.critical as P0 and sends it to PostHog', () => {
    withNodeEnv('production', () => reportLoggedError('critical', 'ledger update failed after transfer'));
    expect(rpc).toHaveBeenCalledWith('write_client_log', expect.objectContaining({ p_level: 'error' }));
    expect(captureException).toHaveBeenCalledTimes(1);
  });

  it('skips expected conditions (validation, not found)', () => {
    withNodeEnv('production', () =>
      reportLoggedError('error', 'lookup missed', { error: { code: 'PGRST116', message: 'no rows' } })
    );
    expect(rpc).not.toHaveBeenCalled();
  });
});
