/**
 * "Return to card" on the admin user page: shown only when there is unspent
 * added money, asks for a reason and a confirm, sends exactly the amount
 * shown, and an unread amount is "couldn't check", never $0.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockFetch = jest.fn();
const mockReturn = jest.fn();
const mockSheet = { choose: jest.fn(), confirm: jest.fn(), notify: jest.fn(), clearNotice: jest.fn() };

jest.mock('../../hooks/use-app-theme', () => ({ useAppTheme: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/supabase', () => ({ supabase: {}, isSupabaseConfigured: true }));
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }), useLocalSearchParams: () => ({}) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('../../components/admin/ConfirmSheet', () => ({
  useAdminSheet: () => mockSheet,
  errorMessage: (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback),
}));
jest.mock('../../lib/admin/cardRefundClient', () => ({
  ...jest.requireActual('../../lib/admin/cardRefundClient'),
  fetchRefundableToCard: (...a: unknown[]) => mockFetch(...a),
  returnToCard: (...a: unknown[]) => mockReturn(...a),
}));

import { AdminReturnToCard } from '../../components/admin/AdminReturnToCard';

const onReturned = jest.fn();
const show = () => render(<AdminReturnToCard userId="u1" username="sam" onReturned={onReturned} />);

beforeEach(() => jest.clearAllMocks());

it('sends the amount shown, with the reason, after a confirm', async () => {
  mockFetch.mockResolvedValueOnce(50).mockResolvedValue(0);
  mockSheet.choose.mockResolvedValue('Added by mistake');
  mockSheet.confirm.mockResolvedValue(true);
  mockReturn.mockResolvedValue({ refundedAmount: 50, pendingAmount: 0, failedAmount: 0, supportAmount: 0 });
  const ui = show();
  const button = await ui.findByText('Return to card');
  await act(async () => {
    fireEvent.press(button);
  });
  await waitFor(() => expect(onReturned).toHaveBeenCalled());
  expect(mockReturn).toHaveBeenCalledTimes(1);
  expect(mockReturn).toHaveBeenCalledWith('u1', 50, 'Added by mistake');
  expect(mockSheet.notify).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success' }));
  await waitFor(() => expect(ui.queryByText('Return to card')).toBeNull());
});

it('cancelling sends nothing', async () => {
  mockFetch.mockResolvedValue(50);
  mockSheet.choose.mockResolvedValue('Other');
  mockSheet.confirm.mockResolvedValue(false);
  const ui = show();
  const button = await ui.findByText('Return to card');
  await act(async () => {
    fireEvent.press(button);
  });
  expect(mockReturn).not.toHaveBeenCalled();
});

it('no button when nothing can go back, or when it could not be read', async () => {
  mockFetch.mockResolvedValueOnce(0);
  const none = show();
  await waitFor(() => expect(mockFetch).toHaveBeenCalled());
  expect(none.queryByText('Return to card')).toBeNull();
  none.unmount();

  mockFetch.mockRejectedValueOnce(new Error('Offline.'));
  const ui = show();
  await ui.findByText(/Couldn't check unspent money/);
  expect(ui.queryByText('Return to card')).toBeNull();
});
