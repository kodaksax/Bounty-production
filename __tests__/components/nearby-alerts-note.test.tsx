/**
 * "We'll tell you when someone near you posts a bounty" under an empty feed
 * (#1199): said only to people the server will really tell, and for everyone
 * else the one thing that's missing.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as React from 'react';

const mockProfile: { zip_code?: string } = {};
jest.mock('../../lib/services/auth-profile-service', () => ({
  authProfileService: { getCurrentProfile: () => mockProfile },
}));
const mockPoint = jest.fn();
const mockSaveZip = jest.fn();
jest.mock('../../lib/services/bounty-location-service', () => ({
  getMyCoordinates: (...a: unknown[]) => mockPoint(...a),
  saveMyZipLocation: (...a: unknown[]) => mockSaveZip(...a),
}));
jest.mock('../../lib/services/location-service', () => ({ locationService: { geocodeAddress: jest.fn(async () => null) } }));
const mockAreas = jest.fn();
jest.mock('../../lib/services/hunter-service-area-service', () => ({
  hunterServiceAreaService: { getAll: (...a: unknown[]) => mockAreas(...a) },
}));
const mockPush = jest.fn();
const mockAsk = jest.fn();
const mockChoices = jest.fn();
jest.mock('../../lib/services/notification-service', () => ({
  notificationService: {
    getPermissionStatus: () => mockPush(),
    getChannelPreferences: () => mockChoices(),
    requestPermissionsAndRegisterToken: () => mockAsk(),
  },
}));
let mockForeground: () => void = () => {};
jest.mock('../../hooks/useForegroundRefresh', () => ({
  useForegroundRefresh: (fn: () => void) => {
    mockForeground = fn;
  },
}));
jest.mock('../../components/ui/app-modal', () => ({
  AppModal: ({ visible, children }: { visible: boolean; children: React.ReactNode }) => (visible ? children : null),
}));

import { NearbyAlertsNote } from '../../components/nearby-alerts-note';

const openSettings = jest.fn(async () => {});
// The shared react-native mock has no Linking.
jest.requireMock('react-native').Linking = { openSettings };

const show = async () => {
  const view = render(<NearbyAlertsNote userId="ana" />);
  await act(async () => {});
  return view;
};

beforeEach(() => {
  jest.clearAllMocks();
  delete mockProfile.zip_code;
  mockPoint.mockResolvedValue({ ok: true, coords: null });
  mockAreas.mockResolvedValue([]);
  mockPush.mockResolvedValue('granted');
  mockChoices.mockResolvedValue({});
  mockSaveZip.mockResolvedValue(true);
});

describe('promised only to people the server can reach', () => {
  it.each([
    ['a ZIP on their profile', () => void (mockProfile.zip_code = '78701')],
    ['a saved point', () => mockPoint.mockResolvedValue({ ok: true, coords: { latitude: 30, longitude: -97 } })],
    ['a work area', () => mockAreas.mockResolvedValue([{ id: 'a1' }])],
  ])('%s, notifications on', async (_name, set) => {
    set();
    const view = await show();
    expect(view.getByText("We'll tell you when someone near you posts a bounty.")).toBeTruthy();
    expect(view.queryByTestId('nearby-alerts-action')).toBeNull();
  });

  it.each([
    ['their location could not be read', () => mockPoint.mockResolvedValue({ ok: false })],
    ['their work areas could not be read', () => mockAreas.mockRejectedValue(new Error('offline'))],
  ])('says nothing when %s', async (_name, set) => {
    set();
    expect((await show()).queryByTestId('nearby-alerts')).toBeNull();
  });

  it('says nothing to someone who turned these alerts off in Bounty', async () => {
    mockProfile.zip_code = '78701';
    mockChoices.mockResolvedValue({ 'marketplace:push': false });
    expect((await show()).queryByTestId('nearby-alerts')).toBeNull();
  });

  it('says nothing to someone signed out', () => {
    expect(render(<NearbyAlertsNote userId={null} />).queryByTestId('nearby-alerts')).toBeNull();
  });
});

describe('the missing step', () => {
  it('no area: asks for a ZIP, says why, and then keeps the promise', async () => {
    const view = await show();
    fireEvent.press(view.getByText('Add my ZIP code'));
    expect(view.getByText(/We'll let you know when someone near you posts a bounty\. Nobody else sees your ZIP\./)).toBeTruthy();
    expect(view.queryByText(/This job is in person/)).toBeNull();
    fireEvent.changeText(view.getByTestId('zip-location-input'), '78701');
    mockPoint.mockResolvedValue({ ok: true, coords: { latitude: 30, longitude: -97 } });
    await act(async () => fireEvent.press(view.getByTestId('zip-location-continue')));
    expect(mockSaveZip).toHaveBeenCalledWith({ userId: 'ana', zip: '78701', coords: null });
    await waitFor(() => expect(view.getByText("We'll tell you when someone near you posts a bounty.")).toBeTruthy());
  });

  it('never asked about notifications: asks, and only on the tap', async () => {
    mockProfile.zip_code = '78701';
    mockPush.mockResolvedValue('undetermined');
    const view = await show();
    expect(mockAsk).not.toHaveBeenCalled();
    mockPush.mockResolvedValue('granted');
    await act(async () => fireEvent.press(view.getByText('Turn on notifications')));
    expect(mockAsk).toHaveBeenCalledTimes(1);
    expect(view.getByText("We'll tell you when someone near you posts a bounty.")).toBeTruthy();
  });

  it('turned off: opens the phone settings, and notices when they come back with it on', async () => {
    mockProfile.zip_code = '78701';
    mockPush.mockResolvedValue('denied');
    const view = await show();
    await act(async () => fireEvent.press(view.getByText('Open settings')));
    expect(openSettings).toHaveBeenCalledTimes(1);
    expect(mockAsk).not.toHaveBeenCalled();
    mockPush.mockResolvedValue('granted');
    await act(async () => mockForeground());
    expect(view.getByText("We'll tell you when someone near you posts a bounty.")).toBeTruthy();
  });
});
