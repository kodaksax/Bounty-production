import { act, renderHook, waitFor } from '@testing-library/react-native';

const mockRead = jest.fn();
jest.mock('../../../lib/services/bounty-location-service', () => ({
  getBountyExactLocation: (...a: unknown[]) => mockRead(...a),
}));
// eslint-disable-next-line import/first
import { useBountyExactLocation } from '../../../hooks/useBountyExactLocation';

const place = (location: string) => ({ location, latitude: null, longitude: null, unit: null });

beforeEach(() => jest.clearAllMocks());

it('reads the address again when the bounty changes, without blanking the old one', async () => {
  mockRead.mockResolvedValueOnce(place('1 Elm St'));
  const r = renderHook(({ v }: { v: string }) => useBountyExactLocation('b1', true, v), {
    initialProps: { v: 'v1' },
  });
  await waitFor(() => expect(r.result.current.exact?.location).toBe('1 Elm St'));

  let answer!: (p: unknown) => void;
  mockRead.mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
  r.rerender({ v: 'v2' });
  expect(r.result.current).toMatchObject({ exact: { location: '1 Elm St' }, isLoading: false });
  await act(async () => answer(place('9 Oak Ave')));
  expect(r.result.current.exact?.location).toBe('9 Oak Ave');

  r.rerender({ v: 'v2' });
  expect(mockRead).toHaveBeenCalledTimes(2);
});

it("never shows one bounty's address on another", async () => {
  mockRead.mockResolvedValueOnce(place('1 Elm St')).mockReturnValueOnce(new Promise(() => {}));
  const r = renderHook(({ id }: { id: string }) => useBountyExactLocation(id, true, 'v1'), {
    initialProps: { id: 'b1' },
  });
  await waitFor(() => expect(r.result.current.exact).toBeTruthy());
  r.rerender({ id: 'b2' });
  expect(r.result.current).toEqual({ exact: null, isLoading: true });
});
