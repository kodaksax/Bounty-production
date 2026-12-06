/**
 * Work radius (hunter_service_areas) in Location settings (HUN-17):
 *  - a failed read is an error with Try again, not "no work radius yet"
 *    (which offered Save and inserted a second primary the server refuses);
 *  - adding or removing an area that fails says so.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

const mockGetAll = jest.fn();
const mockUpsert = jest.fn();
const mockAdd = jest.fn();
const mockRemove = jest.fn();
const mockToast = jest.fn();
let mockPickerChanges: Array<(v: any) => void> = [];

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-router', () => ({ useRouter: () => ({ back: jest.fn(), push: jest.fn(), replace: jest.fn() }) }));
jest.mock('components/ui/settings-screen-header', () => ({ SettingsScreenHeader: () => null }));
jest.mock('../../app/hooks/useLocation', () => ({
  useLocation: () => ({ location: null, permission: { granted: true, canAskAgain: true }, isLoading: false, error: null, requestPermission: jest.fn() }),
}));
jest.mock('../../app/hooks/useAddressLibrary', () => ({
  useAddressLibrary: () => ({ addresses: [], isLoading: false, error: null, addAddress: jest.fn(), updateAddress: jest.fn(), deleteAddress: jest.fn() }),
}));
jest.mock('../../components/location/LocationPickerMap', () => ({
  LocationPickerMap: (props: any) => {
    mockPickerChanges.push(props.onChange);
    return null;
  },
}));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  const { View } = require('react-native');
  return { KeyboardAwareScrollView: ({ children }: any) => <View>{children}</View> };
});
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'hunter-1' }));
jest.mock('../../lib/toast', () => ({ showToast: (...a: unknown[]) => mockToast(...a) }));
jest.mock('../../lib/services/hunter-service-area-service', () => ({
  hunterServiceAreaService: {
    getAll: (...a: unknown[]) => mockGetAll(...a),
    upsertPrimary: (...a: unknown[]) => mockUpsert(...a),
    addArea: (...a: unknown[]) => mockAdd(...a),
    remove: (...a: unknown[]) => mockRemove(...a),
  },
}));

import { LocationSettingsScreen } from '../../components/settings/location-settings-screen';

const PRIMARY = { id: 'a1', label: 'Home', latitude: 40, longitude: -73, radiusMiles: 10, isPrimary: true, createdAt: '2026-01-01' };
const EXTRA = { id: 'a2', label: 'Office', latitude: 41, longitude: -74, radiusMiles: 10, isPrimary: false, createdAt: '2026-01-02' };

beforeEach(() => {
  mockGetAll.mockReset().mockResolvedValue([PRIMARY, EXTRA]);
  mockUpsert.mockReset();
  mockAdd.mockReset();
  mockRemove.mockReset();
  mockToast.mockReset();
  mockPickerChanges = [];
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  (Alert.alert as jest.Mock).mockClear();
});

afterEach(() => jest.restoreAllMocks());

describe('work radius load (HUN-17)', () => {
  it('a failed read shows Try again and no Save (no second primary)', async () => {
    mockGetAll.mockRejectedValueOnce(new Error('Network request failed'));
    render(<LocationSettingsScreen />);
    await waitFor(() => expect(screen.getByText("We couldn't load your work radius")).toBeTruthy());
    expect(mockGetAll).toHaveBeenCalledWith({ throwOnError: true });
    expect(screen.queryByLabelText('Save work radius')).toBeNull();

    await act(async () => fireEvent.press(screen.getByText('Try again')));
    await waitFor(() => expect(screen.getByText('Update work radius')).toBeTruthy());
    expect(mockGetAll).toHaveBeenCalledTimes(2);
  });

  it('a saved radius shows the server row without re-reading', async () => {
    mockGetAll.mockResolvedValue([]);
    mockUpsert.mockResolvedValue({ ...PRIMARY, id: 'new' });
    render(<LocationSettingsScreen />);
    await waitFor(() => expect(screen.getByText('Save work radius')).toBeTruthy());
    act(() => mockPickerChanges[0]({ latitude: 40, longitude: -73, address: 'Home' }));
    await act(async () => fireEvent.press(screen.getByLabelText('Save work radius')));
    expect(mockUpsert).toHaveBeenCalledWith(expect.objectContaining({ existingPrimaryId: undefined }));
    expect(screen.getByText('Update work radius')).toBeTruthy();
    expect(mockGetAll).toHaveBeenCalledTimes(1);
  });
});

describe('add / remove failures (HUN-17)', () => {
  it('a failed add says so', async () => {
    mockAdd.mockResolvedValue(null);
    render(<LocationSettingsScreen />);
    await waitFor(() => expect(screen.getByText('Add another service area')).toBeTruthy());
    fireEvent.press(screen.getByLabelText('Add another service area'));
    const onChange = mockPickerChanges[mockPickerChanges.length - 1];
    await act(async () => onChange({ latitude: 42, longitude: -75, address: 'Gym' }));
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', message: expect.stringContaining("Couldn't add") }));
  });

  it('a failed remove says so and keeps the area', async () => {
    mockRemove.mockResolvedValue(false);
    render(<LocationSettingsScreen />);
    await waitFor(() => expect(screen.getByLabelText('Remove Office')).toBeTruthy());
    fireEvent.press(screen.getByLabelText('Remove Office'));
    const [, , buttons] = (Alert.alert as jest.Mock).mock.calls[0];
    await act(async () => buttons.find((b: any) => b.text === 'Remove').onPress());
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error', message: expect.stringContaining("Couldn't remove") }));
    expect(screen.getByLabelText('Remove Office')).toBeTruthy();
  });
});
