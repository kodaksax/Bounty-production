/**
 * "Sign out everywhere else" ends the other sessions on the auth server.
 * "Revoke", before it, set a flag on a list row that nothing read.
 */
jest.mock('expo-device', () => ({ modelName: 'Pixel 9', DeviceType: { TABLET: 2 } }));
const mockSignOut = jest.fn();
const mockUpdate = jest.fn();
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    auth: {
      signOut: (...a: unknown[]) => mockSignOut(...a),
      getUser: jest.fn(async () => ({ data: { user: { id: 'me' } } })),
    },
    from: (table: string) => {
      const call: unknown[] = [table];
      const chain: any = {
        update: (patch: unknown) => (call.push(['update', patch]), chain),
        eq: (...a: unknown[]) => (call.push(['eq', ...a]), chain),
        neq: (...a: unknown[]) => {
          call.push(['neq', ...a]);
          return mockUpdate(call);
        },
      };
      return chain;
    },
  },
}));

import { deviceService } from '../../../lib/services/device-service';

beforeEach(() => {
  jest.clearAllMocks();
  mockSignOut.mockResolvedValue({ error: null });
  mockUpdate.mockResolvedValue({ error: null });
});

it('ends the other sessions, keeps this one, then tidies the list', async () => {
  expect(await deviceService.signOutOtherDevices()).toBe(true);
  expect(mockSignOut.mock.calls).toEqual([[{ scope: 'others' }]]);
  expect(mockUpdate).toHaveBeenCalledWith([
    'user_devices',
    ['update', { is_active: false }],
    ['eq', 'user_id', 'me'],
    ['neq', 'device_name', 'Pixel 9'],
  ]);
});

it.each([
  ['refused', () => mockSignOut.mockResolvedValue({ error: new Error('500') })],
  ['offline', () => mockSignOut.mockRejectedValue(new Error('Network request failed'))],
])('%s: reports failure and leaves the list as it was', async (_name, fail) => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  fail();
  expect(await deviceService.signOutOtherDevices()).toBe(false);
  expect(mockUpdate).not.toHaveBeenCalled();
});

it('a list that cannot be tidied does not undo a sign-out that worked', async () => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockUpdate.mockRejectedValue(new Error('offline'));
  expect(await deviceService.signOutOtherDevices()).toBe(true);
});
