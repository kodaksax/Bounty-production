/**
 * Admin console MFA preflight (SEC-05): the console asks the server once
 * whether admin tools need an authenticator step-up, and explains it instead
 * of opening a console full of empty screens.
 */
import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { act, fireEvent, render, renderHook, waitFor } from '@testing-library/react-native';

const mockRpc = jest.fn();
const mockListFactors = jest.fn();
jest.mock('../../lib/supabase', () => ({
  supabase: {
    rpc: (...a: unknown[]) => mockRpc(...a),
    auth: { mfa: { listFactors: (...a: unknown[]) => mockListFactors(...a) } },
  },
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('@expo/vector-icons', () => ({ MaterialIcons: () => null }));
jest.mock('../../hooks/use-app-theme', () => ({
  useAppTheme: () => ({
    theme: {
      background: '#000', text: '#fff', textSecondary: '#aaa', primary: '#0a0', primaryLight: '#3c3',
      surfaceSecondary: '#111', border: '#222',
    },
  }),
}));

import { AdminMfaRequired } from '../../components/admin/AdminMfaRequired';
import {
  ADMIN_MFA_PREFLIGHT_TIMEOUT_MS,
  interpretAdminPreflight,
  useAdminMfaPreflight,
} from '../../lib/admin/admin-mfa-preflight';

beforeEach(() => {
  mockRpc.mockReset();
  mockListFactors.mockReset();
  mockListFactors.mockResolvedValue({ data: { all: [] }, error: null });
});

describe('interpretAdminPreflight', () => {
  it('only a 42501 with the mfa_required hint means "needs MFA"', () => {
    expect(interpretAdminPreflight(null)).toBe('ok');
    expect(interpretAdminPreflight(undefined)).toBe('ok');
    expect(interpretAdminPreflight({ code: '42501', hint: 'mfa_required' })).toBe('mfa_required');
    // A non-admin gets the plain 42501: they learn nothing and are not offered MFA.
    expect(interpretAdminPreflight({ code: '42501' })).toBe('unknown');
    expect(interpretAdminPreflight({ code: '42501', hint: null })).toBe('unknown');
    expect(interpretAdminPreflight({ code: 'PGRST301' })).toBe('unknown');
    expect(interpretAdminPreflight({ code: '57014', hint: 'mfa_required' })).toBe('unknown');
  });
});

describe('useAdminMfaPreflight', () => {
  it('does nothing until enabled', () => {
    const { result } = renderHook(() => useAdminMfaPreflight(false));
    expect(result.current.status).toBe('idle');
    expect(mockRpc).not.toHaveBeenCalled();
  });

  it('asks admin_assert_role and reports ok when the server is satisfied', async () => {
    mockRpc.mockResolvedValue({ data: null, error: null });
    const { result } = renderHook(() => useAdminMfaPreflight(true));
    await waitFor(() => expect(result.current.status).toBe('ok'));
    expect(mockRpc).toHaveBeenCalledWith('admin_assert_role');
    expect(mockListFactors).not.toHaveBeenCalled();
  });

  it('reports mfa_required, and whether an authenticator is already set up', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: '42501', hint: 'mfa_required', message: 'admin role required' } });
    mockListFactors.mockResolvedValue({ data: { all: [{ status: 'verified' }] }, error: null });
    const withFactor = renderHook(() => useAdminMfaPreflight(true));
    await waitFor(() => expect(withFactor.result.current.status).toBe('mfa_required'));
    expect(withFactor.result.current.hasVerifiedFactor).toBe(true);

    mockListFactors.mockResolvedValue({ data: { all: [{ status: 'unverified' }] }, error: null });
    const without = renderHook(() => useAdminMfaPreflight(true));
    await waitFor(() => expect(without.result.current.status).toBe('mfa_required'));
    expect(without.result.current.hasVerifiedFactor).toBe(false);
  });

  it('fails open on any other error, a thrown error, or a hung request', async () => {
    mockRpc.mockResolvedValue({ data: null, error: { code: '42501', message: 'admin role required' } });
    const plain = renderHook(() => useAdminMfaPreflight(true));
    await waitFor(() => expect(plain.result.current.status).toBe('unknown'));

    mockRpc.mockRejectedValue(new Error('offline'));
    const thrown = renderHook(() => useAdminMfaPreflight(true));
    await waitFor(() => expect(thrown.result.current.status).toBe('unknown'));

    jest.useFakeTimers();
    try {
      mockRpc.mockReturnValue(new Promise(() => {}));
      const hung = renderHook(() => useAdminMfaPreflight(true));
      expect(hung.result.current.status).toBe('checking');
      act(() => {
        jest.advanceTimersByTime(ADMIN_MFA_PREFLIGHT_TIMEOUT_MS + 1);
      });
      expect(hung.result.current.status).toBe('unknown');
    } finally {
      jest.useRealTimers();
    }
  });

  it('recheck asks again', async () => {
    mockRpc.mockResolvedValueOnce({ data: null, error: { code: '42501', hint: 'mfa_required' } });
    const { result } = renderHook(() => useAdminMfaPreflight(true));
    await waitFor(() => expect(result.current.status).toBe('mfa_required'));
    mockRpc.mockResolvedValueOnce({ data: null, error: null });
    act(() => result.current.recheck());
    await waitFor(() => expect(result.current.status).toBe('ok'));
    expect(mockRpc).toHaveBeenCalledTimes(2);
  });
});

describe('AdminMfaRequired', () => {
  const props = () => ({
    onEnterCode: jest.fn(), onSetUp: jest.fn(), onCheckAgain: jest.fn(), onLeave: jest.fn(),
  });

  it('asks for the code when an authenticator exists', () => {
    const p = props();
    const { getByTestId, queryByTestId, getByText } = render(<AdminMfaRequired hasVerifiedFactor {...p} />);
    expect(getByText(/Admin tools need your authenticator code/)).toBeTruthy();
    expect(queryByTestId('admin-mfa-set-up')).toBeNull();
    fireEvent.press(getByTestId('admin-mfa-enter-code'));
    expect(p.onEnterCode).toHaveBeenCalledTimes(1);
    expect(p.onSetUp).not.toHaveBeenCalled();
  });

  it('offers set-up when none exists (or it is not known yet)', () => {
    for (const known of [false, null]) {
      const p = props();
      const { getByTestId, queryByTestId, unmount } = render(<AdminMfaRequired hasVerifiedFactor={known} {...p} />);
      expect(queryByTestId('admin-mfa-enter-code')).toBeNull();
      fireEvent.press(getByTestId('admin-mfa-set-up'));
      expect(p.onSetUp).toHaveBeenCalledTimes(1);
      unmount();
    }
  });

  it('can re-check or leave', () => {
    const p = props();
    const { getByTestId } = render(<AdminMfaRequired hasVerifiedFactor={false} {...p} />);
    fireEvent.press(getByTestId('admin-mfa-check-again'));
    fireEvent.press(getByTestId('admin-mfa-leave'));
    expect(p.onCheckAgain).toHaveBeenCalledTimes(1);
    expect(p.onLeave).toHaveBeenCalledTimes(1);
  });

  it('uses the app words: no jargon like "aal2" or "MFA" in the copy', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'components', 'admin', 'AdminMfaRequired.tsx'), 'utf8');
    const copy = [...src.matchAll(/>([^<>{}]+)</g)].map((m) => m[1]).join(' ') + [...src.matchAll(/'([^']{12,})'/g)].map((m) => m[1]).join(' ');
    expect(copy).not.toMatch(/aal2|\bMFA\b|\bTOTP\b/);
  });
});

describe('admin layout wiring', () => {
  const layout = fs.readFileSync(path.join(__dirname, '..', '..', 'app', 'admin', '_layout.tsx'), 'utf8');

  it('runs the preflight only for an admin, and still sends a non-admin away', () => {
    expect(layout).toMatch(/useAdminMfaPreflight\(isAdmin && !isLoading\)/);
    expect(layout.indexOf('<Redirect href="/tabs/bounty-app" />')).toBeLessThan(layout.indexOf("mfa.status === 'mfa_required'"));
  });

  it('keeps the admin security screen reachable so an admin can set up an authenticator', () => {
    expect(layout).toMatch(/settings\/security/);
    expect(layout).toMatch(/mfa\.status === 'mfa_required' && !onSecurityScreen/);
  });
});
