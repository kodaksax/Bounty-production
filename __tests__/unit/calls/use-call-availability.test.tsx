/**
 * When the app asks the server whether a call is allowed
 * (hooks/useCallAvailability.ts). A hire that happens while a screen is open
 * must bring the Call button with it.
 */
import { act, renderHook, waitFor } from '@testing-library/react-native';

const mockGet = jest.fn();
jest.mock('lib/services/call-service', () => ({ callService: { getAvailability: (...a: unknown[]) => mockGet(...a) } }));

import { useCallAvailability } from '../../../hooks/useCallAvailability';
import { callRefreshKey } from '../../../lib/calls/call-refresh-key';

const open = { status: 'open', accepted_by: null, updated_at: 't1' };
const hired = { status: 'in_progress', accepted_by: 'h1', updated_at: 't2' };
const NOT_HIRED = { allowed: false, reason: 'not_hired', callerRole: 'hunter' };
const ALLOWED = { allowed: true, reason: null, callerRole: 'hunter' };

const setup = (bounty: any) =>
  renderHook(({ b }: { b: any }) => useCallAvailability('b1', 'poster', callRefreshKey(b, false)), { initialProps: { b: bounty } });

beforeEach(() => mockGet.mockReset());

it('asks again when the hire happens with the screen open', async () => {
  mockGet.mockResolvedValueOnce(NOT_HIRED).mockResolvedValueOnce(ALLOWED);
  const { result, rerender } = setup(open);
  await waitFor(() => expect(result.current.availability).toEqual(NOT_HIRED));
  rerender({ b: hired });
  await waitFor(() => expect(result.current.availability).toEqual(ALLOWED));
  expect(mockGet).toHaveBeenCalledTimes(2);
});

it('does not ask again when nothing about the job changed', async () => {
  mockGet.mockResolvedValue(ALLOWED);
  const { result, rerender } = setup(hired);
  await waitFor(() => expect(result.current.availability).toEqual(ALLOWED));
  rerender({ b: { ...hired } });
  expect(mockGet).toHaveBeenCalledTimes(1);
});

describe('after a failed request', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const wait = (ms: number) => act(async () => { await jest.advanceTimersByTimeAsync(ms); });

  it('asks again by itself, and stops once it has an answer', async () => {
    mockGet.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(ALLOWED);
    const { result } = setup(hired);
    await wait(0);
    expect(result.current.availability).toBeNull();
    await wait(3_000);
    expect(result.current.availability).toEqual(ALLOWED);
    await wait(120_000);
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it('gives up after a few tries, and never asks after the screen closes', async () => {
    mockGet.mockRejectedValue(new Error('offline'));
    setup(hired);
    await wait(300_000);
    expect(mockGet).toHaveBeenCalledTimes(4);

    mockGet.mockClear();
    const { unmount } = setup(hired);
    await wait(0);
    unmount();
    await wait(300_000);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

it.each([
  ['the hire', hired, false],
  ['a dispute', open, true],
  ['the job closing', { ...open, status: 'cancelled' }, false],
])('the key changes with %s', (_n, bounty, dispute) => {
  expect(callRefreshKey(bounty, dispute)).not.toBe(callRefreshKey(open, false));
});
