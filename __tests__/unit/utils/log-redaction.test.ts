import { redactForLog, redactMetadata, redactString } from '../../../lib/utils/log-redaction';

describe('log redaction', () => {
  it('removes sensitive keys at any depth', () => {
    const out = redactMetadata({
      access_token: 'abc',
      nested: { refresh_token: 'def', password: 'hunter2', Authorization: 'Bearer x', ok: 'kept' },
      card: { number: '4242424242424242', cvc: '123', exp_month: 12 },
      email: 'person@example.com',
    }) as any;
    expect(out.access_token).toBe('[redacted]');
    expect(out.nested).toEqual({
      refresh_token: '[redacted]',
      password: '[redacted]',
      Authorization: '[redacted]',
      ok: 'kept',
    });
    expect(out.card).toEqual({ number: '[redacted]', cvc: '[redacted]', exp_month: '[redacted]' });
    expect(out.email).toBe('[redacted]');
  });

  it('masks secrets and personal data inside free text', () => {
    const text = [
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl',
      'secret pi_3Nabc_secret_xyz123',
      'key sk_live_51Habcdefghijkl',
      'mail jane.doe+x@example.co.uk',
      'card 4242 4242 4242 4242',
      'phone +15551234567 and (555) 123-4567',
    ].join(' | ');
    const out = redactString(text);
    expect(out).not.toMatch(/eyJ|pi_3Nabc_secret|sk_live|jane\.doe|4242 4242|5551234567|123-4567/);
    expect(out).toContain('[jwt]');
    expect(out).toContain('[client_secret]');
    expect(out).toContain('[api_key]');
    expect(out).toContain('[email]');
    expect(out).toContain('[number]');
    expect(out).toContain('[phone]');
  });

  it('keeps UUIDs intact so rows can be traced', () => {
    const id = '123e4567-e89b-12d3-a456-426614174000';
    expect(redactString(`bounty ${id} failed`)).toBe(`bounty ${id} failed`);
  });

  it('flattens errors, handles cycles, and bounds size', () => {
    const cyclic: any = { a: 1 };
    cyclic.self = cyclic;
    const out = redactForLog({ err: new Error('bad a@b.co'), cyclic, long: 'x'.repeat(2000) }) as any;
    expect(out.err.message).toBe('bad [email]');
    expect(out.cyclic.self).toBe('[circular]');
    expect(out.long.length).toBeLessThanOrEqual(501);
  });

  it('never throws on hostile input', () => {
    const hostile = {
      get boom() {
        throw new Error('getter');
      },
    };
    expect(() => redactForLog(hostile)).not.toThrow();
    expect(redactMetadata(undefined)).toEqual({});
  });
});
