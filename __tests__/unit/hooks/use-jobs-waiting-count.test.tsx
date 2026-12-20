import { act, renderHook } from '@testing-library/react-native';
import { useJobsWaitingCount } from '../../../hooks/useJobsWaitingCount';

const mockCount = jest.fn();
jest.mock('../../../lib/my-jobs/jobs-waiting', () => ({ countJobsWaitingOn: (...a: unknown[]) => mockCount(...a) }));
let mockForeground: () => void = () => {};
jest.mock('../../../hooks/useForegroundRefresh', () => ({
  useForegroundRefresh: (fn: () => void) => {
    mockForeground = fn;
  },
}));

type Props = { user?: string; revision?: string };
const open = async (props: Props) => {
  const view = renderHook((p: Props) => useJobsWaitingCount(p.user, p.revision ?? ''), { initialProps: props });
  await act(async () => {});
  return view;
};

beforeEach(() => mockCount.mockReset().mockResolvedValue(1));

it('reads again when a notification arrives, a tab changes, or the app returns', async () => {
  const view = await open({ user: 'me', revision: 'bounty:0' });
  expect(view.result.current).toBe(1);
  mockCount.mockResolvedValue(2);
  view.rerender({ user: 'me', revision: 'bounty:1' });
  await act(async () => {});
  expect(view.result.current).toBe(2);
  mockCount.mockResolvedValue(0);
  await act(async () => mockForeground());
  expect(view.result.current).toBe(0);
  expect(mockCount).toHaveBeenCalledTimes(3);
});

it('keeps the last answer when a read fails', async () => {
  const view = await open({ user: 'me', revision: 'a' });
  mockCount.mockRejectedValue(new Error('offline'));
  view.rerender({ user: 'me', revision: 'b' });
  await act(async () => {});
  expect(view.result.current).toBe(1);
});

it('never shows one account the other one’s count', async () => {
  const view = await open({ user: 'me' });
  mockCount.mockReturnValue(new Promise(() => {}));
  view.rerender({ user: 'someone-else' });
  expect(view.result.current).toBe(0);
  view.rerender({ user: undefined });
  await act(async () => {});
  expect(view.result.current).toBe(0);
});

it('a slow early read does not replace a newer one', async () => {
  let slow!: (n: number) => void;
  mockCount.mockReturnValueOnce(new Promise<number>((r) => (slow = r)));
  const view = await open({ user: 'me', revision: 'a' });
  mockCount.mockResolvedValue(5);
  view.rerender({ user: 'me', revision: 'b' });
  await act(async () => {});
  await act(async () => slow(9));
  expect(view.result.current).toBe(5);
});
