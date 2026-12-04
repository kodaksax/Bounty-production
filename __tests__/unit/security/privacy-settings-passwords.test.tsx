/**
 * Change-password fields on Privacy & Security must never reach storage.
 *
 * The screen used to keep the current/new/confirm password in the same state
 * object it wrote to the privacy-settings key on every change, so each
 * keystroke was persisted and reloaded on the next visit. The fields now live
 * in component state only, only the two visibility switches are stored, and
 * an entry left by an earlier build is rewritten without the extra fields.
 *
 * Also covers the change-password failure copy: only a rejected password is
 * "incorrect"; a dropped connection says so instead.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';
import React from 'react';
import { Alert } from 'react-native';

const mockStore = new Map<string, unknown>();
const mockSetSecureJSON = jest.fn(async (key: string, value: unknown) => {
  mockStore.set(key, JSON.parse(JSON.stringify(value)));
});
const mockDeleteSecureItem = jest.fn(async (key: string) => {
  mockStore.delete(key);
});
jest.mock('../../../lib/utils/secure-storage', () => ({
  SecureKeys: { PRIVACY_SETTINGS: '@bountyexpo:secure:privacy_settings' },
  getSecureJSON: jest.fn(async (key: string) => (mockStore.has(key) ? mockStore.get(key) : null)),
  setSecureJSON: (key: string, value: unknown) => mockSetSecureJSON(key, value),
  deleteSecureItem: (key: string) => mockDeleteSecureItem(key),
}));

const mockSignInWithPassword = jest.fn();
const mockUpdateUser = jest.fn();
jest.mock('../../../lib/supabase', () => ({
  supabase: {
    auth: {
      getSession: jest.fn(async () => ({ data: { session: null } })),
      getUser: jest.fn(async () => ({ data: { user: { id: 'u1', email: 'person@example.com' } } })),
      signInWithPassword: (...a: unknown[]) => mockSignInWithPassword(...a),
      updateUser: (...a: unknown[]) => mockUpdateUser(...a),
      mfa: { listFactors: jest.fn(async () => ({ data: { totp: [] } })) },
    },
  },
}));

jest.mock('../../../lib/services/data-export-service', () => ({
  exportAndShareUserData: jest.fn(),
}));
jest.mock('../../../lib/services/device-service', () => ({
  deviceService: { getDevices: jest.fn(async () => []), revokeDevice: jest.fn() },
}));
jest.mock('components/ui/totp-enrollment-modal', () => ({ TotpEnrollmentModal: () => null }));
jest.mock('expo-router', () => ({
  useRouter: () => ({ back: jest.fn(), push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../../lib/toast', () => ({ showToast: jest.fn() }));

// The shared react-native mock (jest.setup.js) has no Switch.
const reactNative = require('react-native');
if (!reactNative.Switch) reactNative.Switch = 'Switch';

import { PrivacySecurityScreen } from '../../../components/settings/privacy-security-screen';

const KEY = '@bountyexpo:secure:privacy_settings';
const STRONG = 'NewValidPass1!';

async function renderScreen() {
  const utils = render(<PrivacySecurityScreen onBack={jest.fn()} />);
  await act(async () => {
    await Promise.resolve();
  });
  return utils;
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStore.clear();
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
});

describe('privacy settings storage', () => {
  it('does not store anything while passwords are typed', async () => {
    const { getByLabelText } = await renderScreen();

    fireEvent.changeText(getByLabelText('Current password'), 'old-secret');
    fireEvent.changeText(getByLabelText('New password'), STRONG);
    fireEvent.changeText(getByLabelText('Confirm new password'), STRONG);

    expect(mockSetSecureJSON).not.toHaveBeenCalled();
    expect(JSON.stringify([...mockStore.values()])).not.toContain('old-secret');
  });

  it('stores only the visibility switches when one changes', async () => {
    const { getByLabelText } = await renderScreen();
    fireEvent.changeText(getByLabelText('Current password'), 'old-secret');

    fireEvent(getByLabelText('Public profile visible'), 'valueChange', false);

    await waitFor(() => expect(mockSetSecureJSON).toHaveBeenCalled());
    expect(mockStore.get(KEY)).toEqual({ showProfilePublic: false, showCompletedBounties: true });
  });

  it('rewrites an entry an earlier build left with password fields in it', async () => {
    mockStore.set(KEY, {
      showProfilePublic: false,
      showCompletedBounties: true,
      passwordCurrent: 'old-secret',
      passwordNew: 'new-secret',
      passwordConfirm: 'new-secret',
      exporting: true,
      sessions: [],
    });

    await renderScreen();

    await waitFor(() => expect(mockDeleteSecureItem).toHaveBeenCalledWith(KEY));
    expect(mockStore.get(KEY)).toEqual({ showProfilePublic: false, showCompletedBounties: true });
  });
});

describe('change password failures', () => {
  async function submit(current: string, next: string, confirm: string) {
    const utils = await renderScreen();
    fireEvent.changeText(utils.getByLabelText('Current password'), current);
    fireEvent.changeText(utils.getByLabelText('New password'), next);
    fireEvent.changeText(utils.getByLabelText('Confirm new password'), confirm);
    await act(async () => {
      fireEvent.press(utils.getByText('Update Password'));
    });
    return utils;
  }

  it('says the connection failed, not that the password is wrong', async () => {
    mockSignInWithPassword.mockResolvedValue({
      error: new AuthRetryableFetchError('Network request failed', 0),
    });

    const { getByLabelText } = await submit('old-secret', STRONG, STRONG);

    expect(Alert.alert).toHaveBeenCalledWith("Couldn't reach the server", expect.any(String));
    expect(Alert.alert).not.toHaveBeenCalledWith('Incorrect Password', expect.anything());
    expect(mockUpdateUser).not.toHaveBeenCalled();
    // What was typed is kept for the retry.
    expect(getByLabelText('New password').props.value).toBe(STRONG);
  });

  it('still says "Incorrect Password" for rejected credentials', async () => {
    mockSignInWithPassword.mockResolvedValue({
      error: new AuthApiError('Invalid login credentials', 400, 'invalid_credentials'),
    });

    await submit('wrong', STRONG, STRONG);

    expect(Alert.alert).toHaveBeenCalledWith('Incorrect Password', expect.any(String));
  });

  it('refuses a confirmation that does not match before contacting the server', async () => {
    await submit('old-secret', STRONG, `${STRONG}x`);

    expect(Alert.alert).toHaveBeenCalledWith("Passwords don't match", expect.any(String));
    expect(mockSignInWithPassword).not.toHaveBeenCalled();
  });
});
