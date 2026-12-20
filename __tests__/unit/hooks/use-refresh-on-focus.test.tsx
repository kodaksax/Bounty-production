/**
 * Coming back to a job screen inside the app (#1178). A dispute opened on the
 * next screen changes no row the job screen watches, so it kept showing the
 * stage from before until someone pulled to refresh.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { renderHook } from '@testing-library/react-native';

let mockFocus: (() => void) | null = null;
jest.mock('expo-router', () => ({
  // The real one runs the latest memoized callback on each focus.
  useFocusEffect: (cb: () => void) => {
    mockFocus = cb;
  },
}));

import { useRefreshOnFocus } from '../../../hooks/useRefreshOnFocus';

describe('useRefreshOnFocus', () => {
  it('leaves the first open to the screen, then refreshes on every return', () => {
    const refresh = jest.fn();
    renderHook(() => useRefreshOnFocus(refresh));
    mockFocus!();
    expect(refresh).not.toHaveBeenCalled();
    mockFocus!();
    mockFocus!();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('a new function is not a focus, and the newest one is used', () => {
    const [before, after] = [jest.fn(), jest.fn()];
    const { rerender } = renderHook(({ fn }: { fn: () => void }) => useRefreshOnFocus(fn), { initialProps: { fn: before } });
    const first = mockFocus;
    mockFocus!();
    rerender({ fn: after });
    expect(mockFocus).toBe(first);
    mockFocus!();
    expect(before).not.toHaveBeenCalled();
    expect(after).toHaveBeenCalledTimes(1);
  });

  it.each([
    'app/in-progress/[bountyId]/hunter/index.tsx',
    'app/in-progress/[bountyId]/hunter/work-in-progress.tsx',
    'app/in-progress/[bountyId]/hunter/review-and-verify.tsx',
    'app/in-progress/[bountyId]/hunter/payout.tsx',
    'app/postings/[bountyId]/index.tsx',
  ])('%s uses it', (file) => {
    expect(readFileSync(join(__dirname, '../../..', file), 'utf8')).toMatch(/useRefreshOnFocus\(/);
  });
});
