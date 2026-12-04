/**
 * Logging out while the server can't be reached (AUTH-10).
 *
 * auth-js resolves `{ error }` (it does not throw) when the revocation request
 * fails, and keeps the session. Logout must still sign this device out: the
 * stored session is dropped and signOut() runs again with nothing stored, which
 * needs no network and emits SIGNED_OUT.
 */
import { AuthRetryableFetchError } from '@supabase/supabase-js';

const mockClearAllSessionData = jest.fn(async () => undefined);
jest.mock('../../../lib/auth-session-storage', () => ({
  clearAllSessionData: (...a: unknown[]) => mockClearAllSessionData(...(a as [])),
}));

import { performLogout } from '../../../lib/services/logout-service';

function deps(signOut: jest.Mock) {
  return {
    supabase: { auth: { signOut } } as any,
    authProfileService: {
      clearUserDraftData: jest.fn().mockResolvedValue(undefined),
      setSession: jest.fn().mockResolvedValue(undefined),
    } as any,
    SecureStore: { deleteItemAsync: jest.fn().mockResolvedValue(undefined) } as any,
    markIntentionalSignOut: jest.fn(),
    router: { replace: jest.fn() },
    currentUserId: 'user-1',
    deregisterPushToken: jest.fn().mockResolvedValue(undefined),
    clearNotificationCache: jest.fn().mockResolvedValue(undefined),
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

it('drops the session on this device when the server sign-out returns an error', async () => {
  const order: string[] = [];
  mockClearAllSessionData.mockImplementation(async () => {
    order.push('clear');
  });
  const signOut = jest
    .fn()
    .mockImplementationOnce(async () => {
      order.push('signOut:server');
      return { error: new AuthRetryableFetchError('Network request failed', 0) };
    })
    .mockImplementation(async () => {
      order.push('signOut:local');
      return { error: null };
    });
  const d = deps(signOut);

  await performLogout(d);

  // The second call runs after the stored session is gone, so it makes no
  // network request and emits SIGNED_OUT.
  expect(order.slice(0, 3)).toEqual(['signOut:server', 'clear', 'signOut:local']);
  for (const call of signOut.mock.calls) expect(call[0]).toEqual({ scope: 'local' });
  expect(d.markIntentionalSignOut).toHaveBeenCalled();
  expect(d.router.replace).toHaveBeenCalledWith('/auth/sign-in-form');
});

it('signs out once when the server confirms', async () => {
  const signOut = jest.fn().mockResolvedValue({ error: null });

  await performLogout(deps(signOut));

  expect(signOut).toHaveBeenCalledTimes(1);
});
