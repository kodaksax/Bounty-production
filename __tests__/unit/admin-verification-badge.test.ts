// UX-02: the badge read profiles.verification_status, which is 'pending' for
// every account, so nobody ever showed as verified.
import { readFileSync } from 'fs';
import path from 'path';

jest.mock('../../lib/supabase', () => ({
  supabase: { from: jest.fn(), functions: { invoke: jest.fn() }, auth: {} },
  isSupabaseConfigured: true,
}));

import { __adminDataClientInternals } from '../../lib/admin/adminDataClient';
import { identityState } from '../../lib/admin/identity-state';

const { mapUser } = __adminDataClientInternals;
// As it is in the database: the legacy column says 'pending' whatever the truth.
const row = { id: 'u1', username: 'someone', verification_status: 'pending' };

describe('admin verification badge', () => {
  test('a Stripe-verified user shows verified', () => {
    const user = mapUser({
      ...row,
      stripe_identity_status: 'verified',
      id_verification_status: 'verified',
    });
    expect(user.verificationStatus).toBe('verified');
    expect(identityState(user.stripeIdentityStatus).label).toBe('ID check: verified');
  });

  test('a requires_input user shows that state, not "pending"', () => {
    const user = mapUser({
      ...row,
      stripe_identity_status: 'requires_input',
      id_verification_status: 'unverified',
    });
    expect(user.verificationStatus).toBe('unverified');
    expect(identityState(user.stripeIdentityStatus).label).toBe('ID check: needs input');
  });

  test('a user verified before Stripe Identity still shows verified', () => {
    expect(mapUser({ ...row, id_verification_status: 'verified' }).verificationStatus).toBe(
      'verified'
    );
  });

  test('a missing status says it was not checked', () => {
    expect(identityState(mapUser(row).stripeIdentityStatus).label).toBe("Couldn't check ID status");
  });

  test('the server filter uses id_verification_status', () => {
    const source = readFileSync(
      path.join(__dirname, '../../supabase/functions/admin-profiles/index.ts'),
      'utf8'
    );
    expect(source).toContain(".eq('id_verification_status', body.verificationStatus)");
    expect(source).not.toContain(".eq('verification_status'");
  });
});
