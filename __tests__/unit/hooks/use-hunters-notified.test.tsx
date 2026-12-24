/**
 * How many hunters were told about a new bounty (hooks/useHuntersNotified.ts):
 * a number only when the server confirms one, otherwise nothing to say.
 */
import { act, renderHook } from '@testing-library/react-native';

const mockRpc = jest.fn();
jest.mock('lib/supabase', () => ({ supabase: { rpc: (...a: unknown[]) => mockRpc(...a) } }));

import { useHuntersNotified } from '../../../hooks/useHuntersNotified';

const tick = (ms: number) => act(async () => void (await jest.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  jest.useFakeTimers();
  mockRpc.mockReset();
});
afterEach(() => jest.useRealTimers());

it('says nothing until someone was told, then the count as it grows', async () => {
  mockRpc
    .mockResolvedValueOnce({ data: 0, error: null })
    .mockResolvedValueOnce({ data: 9, error: null })
    .mockResolvedValue({ data: 21, error: null });
  const { result } = renderHook(() => useHuntersNotified('b1'));
  await tick(0);
  expect(result.current).toBeNull();
  await tick(4_000);
  expect(result.current).toBe(9);
  await tick(60_000);
  expect(result.current).toBe(21);
  expect(mockRpc).toHaveBeenCalledTimes(4);
  expect(mockRpc).toHaveBeenCalledWith('get_my_bounty_hunters_notified', { p_bounty_id: 'b1' });
});

it.each([
  ['the function is not on this server', () => Promise.resolve({ data: null, error: { code: 'PGRST202' } })],
  ['the network is down', () => Promise.reject(new Error('Network request failed'))],
  ['it is not their bounty', () => Promise.resolve({ data: null, error: null })],
])('says nothing when %s', async (_name, answer) => {
  mockRpc.mockImplementation(answer);
  const { result } = renderHook(() => useHuntersNotified('b1'));
  await tick(60_000);
  expect(result.current).toBeNull();
});

it('never carries a count over to the next bounty, and stops asking when closed', async () => {
  mockRpc.mockResolvedValueOnce({ data: 5, error: null }).mockResolvedValue({ data: 0, error: null });
  const { result, rerender, unmount } = renderHook(({ id }: { id: string }) => useHuntersNotified(id), {
    initialProps: { id: 'b1' },
  });
  await tick(0);
  expect(result.current).toBe(5);
  rerender({ id: 'b2' });
  expect(result.current).toBeNull();
  await tick(0);
  unmount();
  const calls = mockRpc.mock.calls.length;
  await tick(60_000);
  expect(mockRpc.mock.calls.length).toBe(calls);
});
