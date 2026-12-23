/**
 * Unit tests for auth-validation utilities, focused on email guards
 * introduced to detect improperly formatted / typo-ed email addresses.
 */

import {
  validateEmail,
  suggestEmailCorrection,
} from '../../../lib/utils/auth-validation';

describe('validateEmail', () => {
  it('accepts valid emails', () => {
    expect(validateEmail('user@gmail.com')).toBeNull();
    expect(validateEmail('first.last@example.org')).toBeNull();
    expect(validateEmail('user+tag@domain.co.uk')).toBeNull();
  });

  it('rejects empty / blank input', () => {
    expect(validateEmail('')).not.toBeNull();
    expect(validateEmail('   ')).not.toBeNull();
  });

  it('rejects missing @ symbol', () => {
    expect(validateEmail('nodomain.com')).not.toBeNull();
  });

  it('rejects missing TLD', () => {
    expect(validateEmail('user@domain')).not.toBeNull();
  });
});

describe('suggestEmailCorrection', () => {
  it('returns null for a correctly formatted common domain', () => {
    expect(suggestEmailCorrection('user@gmail.com')).toBeNull();
    expect(suggestEmailCorrection('hello@yahoo.com')).toBeNull();
    expect(suggestEmailCorrection('me@outlook.com')).toBeNull();
  });

  it('suggests correction for a TLD typo (gmail.comk → gmail.com)', () => {
    expect(suggestEmailCorrection('kcw.diy@gmail.comk')).toBe('kcw.diy@gmail.com');
  });

  it('suggests correction for a transposed-letter domain (gmuil.com → gmail.com)', () => {
    expect(suggestEmailCorrection('leewright093@gmuil.com')).toBe('leewright093@gmail.com');
  });

  it('suggests correction for other common one-character typos', () => {
    expect(suggestEmailCorrection('user@gmial.com')).toBe('user@gmail.com');
    expect(suggestEmailCorrection('user@yahooo.com')).toBe('user@yahoo.com');
    expect(suggestEmailCorrection('user@hotmial.com')).toBe('user@hotmail.com');
  });

  it('returns null for emails with no similar common domain', () => {
    expect(suggestEmailCorrection('user@mycompany.io')).toBeNull();
    expect(suggestEmailCorrection('dev@acme.co')).toBeNull();
  });

  // #1272: the two typo domains found on real production accounts.
  it('catches the typo domains seen in production', () => {
    expect(suggestEmailCorrection('helper@hmail.com')).toBe('helper@gmail.com');
    expect(suggestEmailCorrection('helper@gmail.con')).toBe('helper@gmail.com');
  });

  // #1272: the first provider within two edits used to win, so real short
  // domains were "corrected" into each other.
  it('never suggests a different provider to someone on a real domain', () => {
    for (const domain of ['msn.com', 'mac.com', 'ymail.com', 'aim.com', 'mail.com', 'gmx.com', 'proton.me']) {
      expect(suggestEmailCorrection(`user@${domain}`)).toBeNull();
    }
  });

  it('picks the closest provider, not the first one within reach', () => {
    // one edit from hotmail.com, two from gmail.com
    expect(suggestEmailCorrection('user@hotmal.com')).toBe('user@hotmail.com');
    // one edit from outlook.com
    expect(suggestEmailCorrection('user@outlok.com')).toBe('user@outlook.com');
  });

  it('still catches a one-letter slip on a short provider', () => {
    expect(suggestEmailCorrection('user@aol.con')).toBe('user@aol.com');
    expect(suggestEmailCorrection('user@msn.co')).toBe('user@msn.com');
  });

  it('preserves the original local part in the suggestion', () => {
    const suggestion = suggestEmailCorrection('John.Doe@gmuil.com');
    expect(suggestion).toBe('John.Doe@gmail.com');
  });

  it('returns null for input without @ symbol', () => {
    expect(suggestEmailCorrection('notanemail')).toBeNull();
    expect(suggestEmailCorrection('')).toBeNull();
  });

  it('trims leading/trailing whitespace from the full input before building the suggestion', () => {
    expect(suggestEmailCorrection('  user@gmuil.com  ')).toBe('user@gmail.com');
  });
});
