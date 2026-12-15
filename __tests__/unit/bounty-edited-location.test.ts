const mockGeocode = jest.fn();
const mockReverse = jest.fn();
jest.mock('../../lib/services/location-service', () => ({
  locationService: {
    geocodeAddress: (...a: unknown[]) => mockGeocode(...a),
    reverseGeocodeDetailed: (...a: unknown[]) => mockReverse(...a),
  },
}));
// eslint-disable-next-line import/first
import { describeEditedLocation } from '../../lib/services/bounty-edited-location';

beforeEach(() => jest.clearAllMocks());

it('replaces everything that follows from the address', async () => {
  mockGeocode.mockResolvedValue({ latitude: 38.97, longitude: -76.49 });
  mockReverse.mockResolvedValue({ neighborhood: 'Eastport', postalCode: '21403' });
  expect(await describeEditedLocation('1 Main St, Annapolis, MD', 'in_person')).toEqual({
    location: '1 Main St, Annapolis, MD',
    latitude: 38.97,
    longitude: -76.49,
    neighborhood: 'Eastport',
    zip_code: '21403',
  });
});

it('clears the old neighborhood and ZIP when the address cannot be placed', async () => {
  for (const answer of [() => Promise.resolve(null), () => Promise.reject(new Error('offline'))]) {
    mockGeocode.mockImplementation(answer);
    expect(await describeEditedLocation('Annapolis, MD 21401', 'in_person')).toEqual({
      location: 'Annapolis, MD 21401',
      neighborhood: null,
      zip_code: '21401',
    });
  }
});

it('keeps the new point when only its name is missing', async () => {
  mockGeocode.mockResolvedValue({ latitude: 38.97, longitude: -76.49 });
  mockReverse.mockRejectedValue(new Error('throttled'));
  expect(await describeEditedLocation('Annapolis, MD', 'in_person')).toMatchObject({
    latitude: 38.97,
    neighborhood: null,
  });
});

it('does not place online work on a map', async () => {
  expect(await describeEditedLocation('Online', 'online')).toEqual({ location: 'Online' });
  expect(mockGeocode).not.toHaveBeenCalled();
});
