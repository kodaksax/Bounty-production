/**
 * HUN-02 / HUN-12: what the offer screens do with a failed send.
 */
import {
  APPLICATION_CLOSED_CODE,
  APPLY_REFUSED_COPY,
  APPLY_UNCONFIRMED_COPY,
  classifyApplyFailure,
} from '../../../lib/utils/apply-failure';

describe('classifyApplyFailure', () => {
  it('a dropped connection is unconfirmed and can be sent again', () => {
    expect(classifyApplyFailure('TypeError: Network request failed')).toEqual({
      kind: 'unconfirmed',
      ...APPLY_UNCONFIRMED_COPY,
      retryable: true,
    });
    expect(classifyApplyFailure(new Error('Network request timed out after 15000ms')).kind).toBe('unconfirmed');
  });

  it('a closed bounty is a conflict, never "may have gone through"', () => {
    const f = classifyApplyFailure('This bounty is no longer accepting applications.');
    expect(f.kind).toBe('closed');
    expect(f.retryable).toBe(false);
    expect(f.message).toMatch(/no longer accepting applications/);
  });

  it('the ID-verification trigger opens the ID requirement', () => {
    const f = classifyApplyFailure('This poster requires ID verification to apply');
    expect(f.kind).toBe('id_required');
    expect(f.retryable).toBe(false);
  });

  it('an earlier offer that was turned down is closed, with the service copy', () => {
    const f = classifyApplyFailure("You already sent an offer for this job and it wasn't chosen.", APPLICATION_CLOSED_CODE);
    expect(f).toMatchObject({ kind: 'closed', retryable: false });
    expect(f.message).toMatch(/wasn't chosen/);
  });

  it('a row-level security refusal says the offer was not sent, not "Access Denied"', () => {
    const byCode = classifyApplyFailure('new row violates row-level security policy for table "bounty_requests"', '42501');
    expect(byCode).toEqual({ kind: 'refused', ...APPLY_REFUSED_COPY, retryable: false });
    expect(byCode.title).not.toMatch(/access denied/i);
    expect(classifyApplyFailure('new row violates row-level security policy for table "bounty_requests"').kind).toBe('refused');
  });

  it('a technical refusal is mapped, never shown raw', () => {
    const f = classifyApplyFailure('PGRST301: JWT expired');
    expect(f.kind).toBe('rejected');
    expect(f.message).not.toMatch(/PGRST|JWT/);
  });
});

describe('offer message refusals (#1078)', () => {
  it('keep the sheet open with the reason, as "Edit your message"', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { APPLICATION_MESSAGE_INVALID_CODE } = require('../../../lib/utils/application-message-rules');
    const f = classifyApplyFailure('Remove the email address from your message.', APPLICATION_MESSAGE_INVALID_CODE);
    expect(f).toEqual({
      kind: 'message',
      title: 'Edit your message',
      message: 'Remove the email address from your message.',
      retryable: true,
    });
  });
});
