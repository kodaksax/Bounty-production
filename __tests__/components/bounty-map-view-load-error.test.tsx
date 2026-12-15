/**
 * HUN-01 (map): a failed nearby search used to leave an empty map, which reads
 * as "nothing near you", and still recorded bounty_list_viewed with 0 results.
 * It now keeps any pins already shown and offers "Try again".
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as React from 'react';

// Live updates have their own tests; unmocked, this opens a real socket.
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  ...jest.requireActual('../../hooks/useRealtimeRefresh'),
  useRealtimeRefresh: jest.fn(),
}));
jest.mock('../../lib/config/maps', () => ({ isNativeMapAvailable: true, mapProvider: undefined }));
jest.mock('react-native-map-clustering', () => {
  const ReactMock = require('react');
  return ({ children }: { children?: React.ReactNode }) => ReactMock.createElement('View', { testID: 'map' }, children);
});
jest.mock('react-native-maps', () => {
  const ReactMock = require('react');
  return {
    Marker: ({ children }: { children?: React.ReactNode }) =>
      ReactMock.createElement('View', { testID: 'map-pin' }, children),
  };
});
jest.mock('app/hooks/useLocation', () => ({ useLocation: () => ({ location: null, permission: { granted: false } }) }), {
  virtual: true,
});
jest.mock('expo-router', () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));
jest.mock('../../lib/services/auth-profile-service', () => ({
  authProfileService: { getPrimaryRoleForAnalytics: () => null, getCurrentProfile: () => null },
}));
jest.mock('../../lib/services/monitoring', () => ({ reportError: jest.fn() }));
jest.mock('../../lib/services/bounty-location-service', () => ({ searchBountiesNearby: jest.fn() }));

// eslint-disable-next-line import/first
import { BountyMapView } from '../../components/location/BountyMapView';
// eslint-disable-next-line import/first
import { searchBountiesNearby } from '../../lib/services/bounty-location-service';
// eslint-disable-next-line import/first
import { analyticsService } from '../../lib/services/analytics-service';

const search = searchBountiesNearby as jest.Mock;
const pin = { id: 'b1', title: 'Mow', amount: 40, approx_latitude: 39.3, approx_longitude: -76.6 };

beforeEach(() => jest.clearAllMocks());

it('a failed load offers "Try again" instead of an empty map, and records no list view', async () => {
  search.mockRejectedValueOnce(new Error('Network request failed'));
  const { findByTestId, queryAllByTestId } = render(<BountyMapView />);

  const retry = await findByTestId('map-load-error');
  expect(search.mock.calls[0][0]).toMatchObject({ throwOnError: true });
  expect(queryAllByTestId('map-pin')).toHaveLength(0);
  expect(analyticsService.trackEvent).not.toHaveBeenCalledWith('bounty_list_viewed', expect.anything());

  search.mockResolvedValueOnce([pin]);
  await act(async () => {
    fireEvent.press(retry);
  });
  await waitFor(() => expect(queryAllByTestId('map-pin')).toHaveLength(1));
  expect(queryAllByTestId('map-load-error')).toHaveLength(0);
});
