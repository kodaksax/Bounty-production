/**
 * Settings > Privacy & Security > Phone calls (components/calls/call-settings-section.tsx).
 */
import * as React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { lightTheme } from '../../../lib/themes/lightTheme';

jest.mock('lib/themes/AppThemeContext', () => ({ useAppThemeContext: () => ({ theme: lightTheme }) }));
jest.mock('../../../lib/toast', () => ({ showToast: jest.fn() }));
let mockEnabled = true;
jest.mock('../../../lib/calls/calls-flag', () => ({ useCallsEnabled: () => mockEnabled }));
const mockGet = jest.fn();
const mockSet = jest.fn();
jest.mock('../../../lib/services/call-service', () => ({
  callService: {
    getMyNumber: () => mockGet(),
    setCallsEnabled: (v: boolean) => mockSet(v),
  },
}));

import { CallSettingsSection } from '../../../components/calls/call-settings-section';

// jest.setup's react-native mock has no Switch; a host component is enough
// to read its props and fire onValueChange.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const rn = require('react-native');
rn.Switch = rn.Switch ?? 'Switch';

beforeEach(() => {
  jest.clearAllMocks();
  mockEnabled = true;
});

it('shows nothing while calls are not rolled out', () => {
  mockEnabled = false;
  const { toJSON } = render(<CallSettingsSection />);
  expect(toJSON()).toBeNull();
  expect(mockGet).not.toHaveBeenCalled();
});

it('without a verified number: says where to verify one', async () => {
  mockGet.mockResolvedValue({ hasPhone: false, last4: null, callsEnabled: true });
  const { findByText } = render(<CallSettingsSection />);
  expect(await findByText('No verified phone number')).toBeTruthy();
});

it('with a number: only the last 4 digits, and calls can be turned off', async () => {
  mockGet.mockResolvedValue({ hasPhone: true, last4: '0101', callsEnabled: true });
  mockSet.mockResolvedValue({ hasPhone: true, last4: '0101', callsEnabled: false });
  const { findByText, getByLabelText } = render(<CallSettingsSection />);
  expect(await findByText('They can call your number ending in 0101.')).toBeTruthy();
  fireEvent(getByLabelText("Let people I'm working with call me"), 'valueChange', false);
  await waitFor(() => expect(mockSet).toHaveBeenCalledWith(false));
  expect(await findByText("Bounty won't give anyone your number. You can still call them.")).toBeTruthy();
});

it('says plainly that the number is shared', async () => {
  mockGet.mockResolvedValue({ hasPhone: true, last4: '0101', callsEnabled: true });
  const { findByText } = render(<CallSettingsSection />);
  expect(await findByText(/They see your phone number, and you see theirs/)).toBeTruthy();
});
