/**
 * The "delete my account" conversation in Settings (#1163): nobody is asked to
 * confirm before they have been told what stands in the way, and nothing says
 * "deleted" unless the server did.
 */
import { act, renderHook } from '@testing-library/react-native';
import { Alert } from 'react-native';

const mockCheck = jest.fn();
const mockDelete = jest.fn();
jest.mock('../../../lib/services/account-deletion-service', () => ({
  ACCOUNT_DELETION_COPY: { sessionEnded: 'Sign in again.', unexpected: 'Unexpected.' },
  checkAccountDeletion: () => mockCheck(),
  deleteUserAccount: () => mockDelete(),
}));
const mockClearDrafts = jest.fn(async () => undefined);
jest.mock('../../../lib/services/auth-profile-service', () => ({
  authProfileService: { clearUserDraftData: (...a: unknown[]) => (mockClearDrafts as any)(...a) },
}));
const mockMark = jest.fn();
const mockUnmark = jest.fn();
jest.mock('../../../lib/utils/session-handler', () => ({
  markIntentionalSignOut: () => mockMark(),
  clearIntentionalSignOut: () => mockUnmark(),
}));
const mockPush = jest.fn();
const mockReplace = jest.fn();
jest.mock('expo-router', () => ({ router: { push: (h: unknown) => mockPush(h), replace: (h: unknown) => mockReplace(h) } }));
jest.mock('expo-secure-store', () => ({ deleteItemAsync: jest.fn(async () => undefined) }));

import { useDeleteAccount } from '../../../hooks/useDeleteAccount';

type Button = { text: string; onPress?: () => void };
/** Every dialog shown, and what to press in each: a button's text, or null to dismiss it. */
let shown: { title: string; message: string; buttons: Button[] }[] = [];
let presses: (string | null)[] = [];

const clear = { ok: true, check: { reasons: [], openJobs: 1, pendingOffers: 0, givenUp: 0 } };
const blocked = { ok: true, check: { reasons: [{ code: 'balance', amount: 40, withdrawable: 40 }], openJobs: 0, pendingOffers: 0, givenUp: 0 } };

async function start(userId: string | null = 'me') {
  const { result } = renderHook(() => useDeleteAccount(userId));
  await act(async () => {
    result.current.start();
    result.current.start(); // a double tap is one conversation
    for (let i = 0; i < 20; i++) await Promise.resolve();
  });
  return result;
}

beforeEach(() => {
  jest.clearAllMocks();
  shown = [];
  presses = [];
  Alert.alert = jest.fn((title: string, message: string, buttons: Button[] = [], options?: { onDismiss?: () => void }) => {
    shown.push({ title, message, buttons });
    const press = presses.shift();
    if (press === null) options?.onDismiss?.();
    else if (press) buttons.find(b => b.text === press)?.onPress?.();
  }) as never;
  mockCheck.mockResolvedValue(clear);
  mockDelete.mockResolvedValue({ success: true, message: '' });
});

const titles = () => shown.map(s => s.title);

it('checks, says what is lost, confirms twice, then deletes', async () => {
  presses = ['Delete', 'Yes, delete it'];
  const result = await start();
  expect(titles()).toEqual(['Delete your account?', 'Delete it for good?', 'Account deleted']);
  expect(shown[0].message).toContain('Your open job, which will be taken down');
  expect(mockCheck).toHaveBeenCalledTimes(1);
  expect(mockDelete).toHaveBeenCalledTimes(1);
  expect(mockMark).toHaveBeenCalled();
  expect(mockClearDrafts).toHaveBeenCalledWith('me');
  expect(mockReplace).toHaveBeenCalledWith('/auth/sign-in-form');
  expect(result.current.busy).toBe(false);
});

it('with something in the way: says what, offers to fix it, and never asks to confirm', async () => {
  mockCheck.mockResolvedValue(blocked);
  presses = ['Open wallet'];
  await start();
  expect(titles()).toEqual(["You can't delete your account yet"]);
  expect(shown[0].buttons.map(b => b.text)).toEqual(['Close', 'Contact support', 'Open wallet']);
  expect(mockPush).toHaveBeenCalledWith('/tabs/bounty-app?tab=wallet');
  expect(mockDelete).not.toHaveBeenCalled();
});

it.each([['Cancel'], [null]])('stops at the first question (%s)', async press => {
  presses = [press];
  const result = await start();
  expect(titles()).toEqual(['Delete your account?']);
  expect(mockDelete).not.toHaveBeenCalled();
  expect(result.current.busy).toBe(false);
});

it('stops at the second question', async () => {
  presses = ['Delete', 'Cancel'];
  await start();
  expect(mockDelete).not.toHaveBeenCalled();
});

it('a check that could not be made can be tried again, and is never taken as a yes', async () => {
  mockCheck.mockResolvedValueOnce({ ok: false, retryable: true, message: "We couldn't check." });
  presses = ['Try again', 'Cancel'];
  await start();
  expect(titles()).toEqual(["Couldn't delete your account", 'Delete your account?']);
  expect(mockCheck).toHaveBeenCalledTimes(2);
  expect(mockDelete).not.toHaveBeenCalled();
});

it('something that came up after the check is explained the same way, and they stay signed in', async () => {
  mockDelete.mockResolvedValue({ success: false, retryable: false, message: 'x', reasons: [{ code: 'job_as_helper', count: 1, titles: ['Move a couch'] }] });
  presses = ['Delete', 'Yes, delete it', 'See my jobs'];
  await start();
  expect(shown[2]).toMatchObject({ title: "You can't delete your account yet", message: "You're working on “Move a couch”. Finish it, or ask to cancel, first." });
  expect(mockPush).toHaveBeenCalledWith('/tabs/bounty-app?tab=messages');
  expect(mockUnmark).toHaveBeenCalled();
  expect(mockReplace).not.toHaveBeenCalled();
});

it('a failed delete can be retried without starting over', async () => {
  mockDelete.mockResolvedValueOnce({ success: false, retryable: true, message: "We couldn't reach the server." });
  presses = ['Delete', 'Yes, delete it', 'Try again'];
  await start();
  expect(titles()).toEqual(['Delete your account?', 'Delete it for good?', "Couldn't delete your account", 'Account deleted']);
  expect(mockDelete).toHaveBeenCalledTimes(2);
});

it('an unexpected error does not leave the sign-out marked as intended', async () => {
  mockDelete.mockRejectedValue(new Error('boom'));
  jest.spyOn(console, 'error').mockImplementation(() => {});
  presses = ['Delete', 'Yes, delete it'];
  const result = await start();
  expect(shown[2]).toMatchObject({ title: "Couldn't delete your account", message: 'Unexpected.' });
  expect(mockUnmark).toHaveBeenCalled();
  expect(result.current.busy).toBe(false);
});

it('without a signed-in person it asks them to sign in', async () => {
  await start(null);
  expect(shown).toMatchObject([{ message: 'Sign in again.' }]);
  expect(mockCheck).not.toHaveBeenCalled();
});
