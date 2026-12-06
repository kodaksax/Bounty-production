/**
 * Regression coverage for the "deleted account, created a new one, got
 * routed into an old/legacy onboarding flow" bug.
 *
 * Root cause: clearLocalUserData() in account-deletion-service.ts hardcoded
 * a list of AsyncStorage key names (`@bounty_onboarding_complete`,
 * `@bounty_onboarding_completed` with no `:userId` suffix) that did not
 * match what the current onboarding code actually writes
 * (`@bounty_onboarding_completed:<userId>`, `@bounty_onboarding_state[:userId]`,
 * `@bounty_has_signed_in_before`). Account deletion was therefore a near
 * no-op for onboarding state: a new account created on the same device could
 * resume the deleted account's in-progress onboarding draft and/or its
 * cached welcome-screen experiment arm instead of starting fresh.
 *
 * These tests assert the real keys get removed, using an in-memory
 * AsyncStorage mock so getAllKeys()/multiRemove() behave like the real thing.
 */

// In-memory AsyncStorage so getAllKeys()/multiRemove() reflect what setItem() wrote.
const store = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  getItem: jest.fn((key: string) => Promise.resolve(store.has(key) ? store.get(key)! : null)),
  setItem: jest.fn((key: string, value: string) => {
    store.set(key, value);
    return Promise.resolve();
  }),
  removeItem: jest.fn((key: string) => {
    store.delete(key);
    return Promise.resolve();
  }),
  multiRemove: jest.fn((keys: string[]) => {
    keys.forEach(k => store.delete(k));
    return Promise.resolve();
  }),
  getAllKeys: jest.fn(() => Promise.resolve([...store.keys()])),
}));

const mockGetSession = jest.fn();
const mockSignOut = jest.fn().mockResolvedValue({ error: null });
// Any client-side delete is recorded here; deletion must only ever happen on
// the server.
const mockClientDelete = jest.fn();
jest.mock('../../../lib/supabase', () => {
  const chain: any = {};
  chain.select = () => chain;
  chain.eq = () => chain;
  chain.in = () => chain;
  chain.delete = (...args: unknown[]) => {
    mockClientDelete(...args);
    return chain;
  };
  chain.then = (resolve: (value: unknown) => unknown) =>
    Promise.resolve({ data: [], count: 0, error: null }).then(resolve);
  return {
    supabase: {
      auth: {
        getSession: (...args: unknown[]) => mockGetSession(...args),
        signOut: (...args: unknown[]) => mockSignOut(...args),
      },
      from: jest.fn(() => chain),
    },
  };
});

jest.mock('../../../lib/config/api', () => ({
  getApiBaseUrl: jest.fn(() => 'http://localhost:3001'),
}));

import {
  ACCOUNT_DELETION_COPY,
  deleteUserAccount,
} from '../../../lib/services/account-deletion-service';

const USER_ID = 'user-being-deleted';
const OTHER_USER_ID = 'other-user-on-shared-device';

describe('deleteUserAccount local-storage cleanup', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    store.clear();

    mockGetSession.mockResolvedValue({
      data: { session: { user: { id: USER_ID }, access_token: 'token-abc' } },
      error: null,
    });

    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }),
    });
  });

  function seedRealisticLocalState() {
    // Keys the current onboarding code actually writes for the deleted user.
    store.set(`@bounty_onboarding_completed:${USER_ID}`, 'true');
    store.set(`@bounty_onboarding_state:${USER_ID}`, JSON.stringify({ intent: 'poster' }));
    store.set('@bounty_has_signed_in_before', 'true');
    // Anon pre-auth draft, in case it never migrated onto the user-scoped key.
    store.set('@bounty_onboarding_state', JSON.stringify({ intent: 'hunter' }));
    // Legacy caches this function has always cleared.
    store.set('BE:userProfile', JSON.stringify({ username: 'deleted_user' }));
    store.set('BE:acceptedLegal', 'true');
    // A second account's own state should not be touched by deleting this one.
    store.set(`@bounty_onboarding_completed:${OTHER_USER_ID}`, 'true');
  }

  it('clears the real per-user onboarding-completed flag', async () => {
    await seedRealisticLocalState();

    const result = await deleteUserAccount();

    expect(result.success).toBe(true);
    expect(store.has(`@bounty_onboarding_completed:${USER_ID}`)).toBe(false);
  });

  it('clears the in-progress onboarding draft, both user-scoped and anon pre-auth copies', async () => {
    await seedRealisticLocalState();

    await deleteUserAccount();

    expect(store.has(`@bounty_onboarding_state:${USER_ID}`)).toBe(false);
    expect(store.has('@bounty_onboarding_state')).toBe(false);
  });

  it('clears the device has-signed-in-before flag so the next launch is treated as first-time', async () => {
    await seedRealisticLocalState();

    await deleteUserAccount();

    expect(store.has('@bounty_has_signed_in_before')).toBe(false);
  });

  it('still clears the legacy profile-cache keys', async () => {
    await seedRealisticLocalState();

    await deleteUserAccount();

    expect(store.has('BE:userProfile')).toBe(false);
    expect(store.has('BE:acceptedLegal')).toBe(false);
  });

  it('surfaces a partial-deletion warning instead of reporting silent full success', async () => {
    await seedRealisticLocalState();
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        warning: 'partial_deletion_auth_identity_retained',
      }),
    });
    const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});

    const result = await deleteUserAccount();

    expect(result.success).toBe(true);
    expect(result.message).toContain('some account data could not be fully removed');
    expect(consoleErrorSpy).toHaveBeenCalledWith(
      expect.stringContaining('PARTIAL DELETION'),
      USER_ID
    );

    consoleErrorSpy.mockRestore();
  });
});

describe('deleteUserAccount when the server does not confirm', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    store.clear();
    store.set(`@bounty_onboarding_completed:${USER_ID}`, 'true');
    mockGetSession.mockResolvedValue({
      data: { session: { user: { id: USER_ID }, access_token: 'token-abc' } },
      error: null,
    });
  });

  function expectNothingDeleted() {
    expect(mockClientDelete).not.toHaveBeenCalled();
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(store.has(`@bounty_onboarding_completed:${USER_ID}`)).toBe(true);
  }

  it('reports a network failure as not deleted, offers a retry, and deletes nothing from the client', async () => {
    (global as any).fetch = jest.fn().mockRejectedValue(new TypeError('Network request failed'));

    const result = await deleteUserAccount();

    expect(result.success).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.message).toBe(ACCOUNT_DELETION_COPY.unreachable);
    expectNothingDeleted();
  });

  it('reports a timeout without claiming the account is gone', async () => {
    const abort = new Error('Aborted');
    abort.name = 'AbortError';
    (global as any).fetch = jest.fn().mockRejectedValue(abort);

    const result = await deleteUserAccount();

    expect(result.success).toBe(false);
    expect(result.retryable).toBe(true);
    expect(result.message).toBe(ACCOUNT_DELETION_COPY.timeout);
    expectNothingDeleted();
  });

  it('shows fixed copy for a server error, never the server text', async () => {
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({
        success: false,
        message: 'Failed to delete account: permission denied for table profiles',
      }),
      text: async () => 'permission denied for table profiles',
    });

    const result = await deleteUserAccount();

    expect(result.success).toBe(false);
    expect(result.message).toBe(ACCOUNT_DELETION_COPY.server);
    expect(result.message).not.toContain('permission denied');
    expectNothingDeleted();
  });

  it('asks the user to sign in again on 401, without a retry', async () => {
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Invalid or expired token' }),
    });

    const result = await deleteUserAccount();

    expect(result.success).toBe(false);
    expect(result.retryable).toBe(false);
    expect(result.message).toBe(ACCOUNT_DELETION_COPY.sessionEnded);
    expectNothingDeleted();
  });

  it('does not treat a 2xx without a readable success body as deleted', async () => {
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token <');
      },
    });

    const result = await deleteUserAccount();

    expect(result.success).toBe(false);
    expect(result.message).toBe(ACCOUNT_DELETION_COPY.notConfirmed);
    expectNothingDeleted();
  });

  it('signs this device out only after the server confirms', async () => {
    (global as any).fetch = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });

    const result = await deleteUserAccount();

    expect(result.success).toBe(true);
    expect(mockClientDelete).not.toHaveBeenCalled();
    expect(mockSignOut).toHaveBeenCalled();
  });
});
