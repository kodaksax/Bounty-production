// UX-12: the admin tab used to be switched off on every launch, so each cold
// start took ~5 taps to reach the console. The choice is now kept, and shown
// only for a verified admin.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';

const getSession = jest.fn();

jest.mock('../../lib/supabase', () => ({
  isSupabaseConfigured: true,
  supabase: {
    auth: {
      getSession: (...a: unknown[]) => getSession(...a),
      onAuthStateChange: jest.fn(() => ({ data: { subscription: { unsubscribe: jest.fn() } } })),
    },
  },
}));

jest.mock('../../lib/utils/auth-diagnostics', () => ({
  logAuthLifecycleEvent: jest.fn(),
  runAuthStageWithTimeout: ({ run }: { run: () => Promise<unknown> }) => run(),
}));

import { AdminProvider, useAdmin } from '../../lib/admin-context';

const store: Record<string, string> = {};
const getItem = AsyncStorage.getItem as jest.Mock;
const setItem = AsyncStorage.setItem as jest.Mock;

let latest: ReturnType<typeof useAdmin> | null = null;
function Probe() {
  latest = useAdmin();
  return null;
}

function session(role?: string) {
  return { data: { session: { user: { id: 'u1', app_metadata: role ? { role } : {} } } }, error: null };
}

beforeEach(() => {
  for (const k of Object.keys(store)) delete store[k];
  getItem.mockImplementation(async (k: string) => store[k] ?? null);
  setItem.mockImplementation(async (k: string, v: string) => {
    store[k] = v;
  });
  latest = null;
});

test('a verified admin who turned the tab on still has it after a cold start', async () => {
  store['BE:adminTabEnabled'] = 'true';
  getSession.mockResolvedValue(session('admin'));
  render(
    <AdminProvider>
      <Probe />
    </AdminProvider>
  );
  await waitFor(() => expect(latest?.isAdmin).toBe(true));
  await waitFor(() => expect(latest?.isAdminTabEnabled).toBe(true));
  // Never written back to 'false' on mount.
  expect(setItem).not.toHaveBeenCalledWith('BE:adminTabEnabled', 'false');
});

test('NEGATIVE: a stored "on" is ignored for an account that is not a verified admin', async () => {
  store['BE:adminTabEnabled'] = 'true';
  getSession.mockResolvedValue(session());
  render(
    <AdminProvider>
      <Probe />
    </AdminProvider>
  );
  await waitFor(() => expect(latest?.isLoading).toBe(false));
  await act(async () => {});
  expect(latest?.isAdmin).toBe(false);
  expect(latest?.isAdminTabEnabled).toBe(false);
});

test('turning it off is kept too', async () => {
  store['BE:adminTabEnabled'] = 'true';
  getSession.mockResolvedValue(session('admin'));
  render(
    <AdminProvider>
      <Probe />
    </AdminProvider>
  );
  await waitFor(() => expect(latest?.isAdminTabEnabled).toBe(true));
  await act(async () => {
    await latest!.setAdminTabEnabled(false);
  });
  expect(latest?.isAdminTabEnabled).toBe(false);
  expect(store['BE:adminTabEnabled']).toBe('false');
});
