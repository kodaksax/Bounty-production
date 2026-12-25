/**
 * The poster's reward control (components/poster/reward-control.tsx, #1078),
 * with the server mocked. Pins: the current reward is on the job page; the
 * sheet raises and lowers in $5 steps or by typing; it says the new reward
 * and that nothing is charged before the poster confirms; it never offers
 * what the server would refuse, and shows the server's reason when it does.
 */
import * as React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { lightTheme } from '../../lib/themes/lightTheme';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));
const mockGetStatus = jest.fn();
const mockSetReward = jest.fn();
jest.mock('../../lib/services/bounty-reward-service', () => ({
  bountyRewardService: {
    getStatus: (...a: unknown[]) => mockGetStatus(...a),
    setReward: (...a: unknown[]) => mockSetReward(...a),
  },
}));

import { RewardRow } from '../../components/poster/reward-control';

const OPEN = { amount: 80, minimumAmount: 5, maximumAmount: 10000, pendingOffers: 0, lockedReason: null, canRaise: true, canLower: true };

function renderRow() {
  const onChanged = jest.fn();
  const utils = render(<RewardRow bountyId="b1" amount={80} onChanged={onChanged} />);
  return { ...utils, onChanged };
}
/** All the text rendered under a node. */
const text = (n: any): string =>
  typeof n === 'string' ? n : Array.isArray(n) ? n.map(text).join(' ') : n && n.children ? text(n.children) : '';

beforeEach(() => jest.clearAllMocks());

it('shows the current reward on the job page', () => {
  const { getByText } = renderRow();
  expect(getByText('$80')).toBeTruthy();
  expect(getByText('Change')).toBeTruthy();
});

it('raises in $5 steps, shows what changes, then saves with the amount it showed', async () => {
  mockGetStatus.mockResolvedValue(OPEN);
  mockSetReward.mockResolvedValue({ amount: 90, previousAmount: 80, changed: true });
  const { getByText, getByTestId, onChanged } = renderRow();
  fireEvent.press(getByText('Change'));
  await waitFor(() => expect(getByTestId('reward-input').props.value).toBe('80'));
  // Nothing to save until the amount changes.
  expect(getByTestId('reward-save').props.accessibilityState?.disabled).toBe(true);

  fireEvent.press(getByTestId('reward-plus'));
  fireEvent.press(getByTestId('reward-plus'));
  expect(getByTestId('reward-input').props.value).toBe('90');
  expect(text(getByTestId('reward-preview'))).toContain('Nothing is charged now.');
  expect(text(getByTestId('reward-preview'))).not.toContain('Your helper will get');

  fireEvent.press(getByText('Change reward to $90'));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(90));
  // Sent with the reward the poster was looking at, so a stale screen is refused.
  expect(mockSetReward).toHaveBeenCalledWith('b1', 90, 80);
});

it('takes a typed amount and lowers it', async () => {
  mockGetStatus.mockResolvedValue(OPEN);
  mockSetReward.mockResolvedValue({ amount: 62.5, previousAmount: 80, changed: true });
  const { getByText, getByTestId, onChanged } = renderRow();
  fireEvent.press(getByText('Change'));
  await waitFor(() => getByTestId('reward-input'));
  fireEvent.changeText(getByTestId('reward-input'), '$62.50');
  fireEvent.press(getByText('Change reward to $62.50'));
  await waitFor(() => expect(onChanged).toHaveBeenCalledWith(62.5));
});

it('refuses under the minimum before asking the server', async () => {
  mockGetStatus.mockResolvedValue(OPEN);
  const { getByText, getByTestId, queryByText } = renderRow();
  fireEvent.press(getByText('Change'));
  await waitFor(() => getByTestId('reward-input'));
  // The minimum is only mentioned once they go under it.
  expect(queryByText(/at least/i)).toBeNull();
  fireEvent.changeText(getByTestId('reward-input'), '3');
  expect(text(getByTestId('reward-problem'))).toContain('The reward has to be at least $5.');
  fireEvent.press(getByTestId('reward-save'));
  expect(mockSetReward).not.toHaveBeenCalled();
});

it('with offers pending: can raise, cannot lower, and says why', async () => {
  mockGetStatus.mockResolvedValue({ ...OPEN, pendingOffers: 1, canLower: false });
  const { getByText, getByTestId } = renderRow();
  fireEvent.press(getByText('Change'));
  await waitFor(() => getByTestId('reward-input'));
  expect(getByTestId('reward-minus').props.accessibilityState?.disabled).toBe(true);
  expect(text(getByTestId('reward-hint'))).toContain('Someone has offered to do this for the current reward');
  fireEvent.changeText(getByTestId('reward-input'), '70');
  expect(text(getByTestId('reward-problem'))).toContain('can’t go lower');
  expect(getByTestId('reward-save').props.accessibilityState?.disabled).toBe(true);
  fireEvent.changeText(getByTestId('reward-input'), '100');
  expect(text(getByTestId('reward-preview'))).toContain('The person who already offered will see the higher reward.');
});

it('explains a locked reward instead of offering a stepper', async () => {
  mockGetStatus.mockResolvedValue({ ...OPEN, lockedReason: 'funds_held', canRaise: false, canLower: false });
  const { getByText, getByTestId, queryByTestId } = renderRow();
  fireEvent.press(getByText('Change'));
  await waitFor(() => getByTestId('reward-locked'));
  expect(text(getByTestId('reward-locked'))).toContain('already held at this reward');
  expect(queryByTestId('reward-input')).toBeNull();
});

it("shows the server's refusal and keeps the sheet open", async () => {
  mockGetStatus.mockResolvedValue(OPEN);
  mockSetReward.mockRejectedValue({ message: 'bounty_reward_locked: lower_with_offers', details: 'lower_with_offers' });
  const { getByText, getByTestId, onChanged } = renderRow();
  fireEvent.press(getByText('Change'));
  await waitFor(() => getByTestId('reward-input'));
  fireEvent.press(getByTestId('reward-minus'));
  fireEvent.press(getByText('Change reward to $75'));
  await waitFor(() => expect(text(getByTestId('reward-error'))).toContain('Someone offered while you were changing it'));
  expect(onChanged).not.toHaveBeenCalled();
  expect(getByTestId('reward-sheet')).toBeTruthy();
});

it('says when it could not load, with a retry', async () => {
  mockGetStatus.mockRejectedValueOnce(new Error('Network request failed')).mockResolvedValueOnce(OPEN);
  const { getByText, getByTestId } = renderRow();
  fireEvent.press(getByText('Change'));
  await waitFor(() => getByText('Try again'));
  fireEvent.press(getByText('Try again'));
  await waitFor(() => expect(getByTestId('reward-input').props.value).toBe('80'));
});
