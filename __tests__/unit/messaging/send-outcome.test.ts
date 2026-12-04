/**
 * Only a message the server has may be shown as sent (MSG-01 / HUN-05).
 */
import { sendOutcome } from '../../../lib/messaging/send-outcome';

describe('sendOutcome', () => {
  it('a stored message is sent', () => {
    expect(sendOutcome({ message: { id: 'm1', status: 'sent' } })).toEqual({ kind: 'sent' });
    expect(sendOutcome({ message: { id: 'm1' } })).toEqual({ kind: 'sent' });
  });

  it('a message queued on this device while offline is not sent', () => {
    expect(sendOutcome({ message: { id: 'temp-123', status: 'sending' } })).toEqual({ kind: 'queued' });
    expect(sendOutcome({ message: { id: 'temp-123' } })).toEqual({ kind: 'queued' });
  });

  it('a refused message carries its reason', () => {
    expect(sendOutcome({ message: {} as any, error: 'Message is too long (max 5000 characters)' })).toEqual({
      kind: 'failed',
      reason: 'Message is too long (max 5000 characters)',
    });
  });

  it('nothing back is a failure', () => {
    expect(sendOutcome(undefined)).toEqual({ kind: 'failed', reason: null });
    expect(sendOutcome(null)).toEqual({ kind: 'failed', reason: null });
    expect(sendOutcome({ message: {} as any })).toEqual({ kind: 'failed', reason: null });
    expect(sendOutcome({ message: { id: 'm1', status: 'failed' } })).toEqual({ kind: 'failed', reason: null });
  });
});
