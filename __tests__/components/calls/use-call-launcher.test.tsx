/**
 * When the Call button shows (components/calls/use-call-launcher.tsx).
 * Hidden: flag off, website, still loading, and reasons nobody can act on
 * (before the hire, money not held, job closed, not the two people on the
 * job). Shown, and
 * a tap explains: add your phone, quiet hours, a report is open, ...
 */
import * as React from 'react';
import { act, render } from '@testing-library/react-native';
import { Text } from 'react-native';

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
jest.mock('../../../components/calls/call-sheet', () => ({ CallSheet: () => null }));
jest.mock('../../../components/ReportModal', () => ({ ReportModal: () => null }));

const mockCapture = jest.fn();
jest.mock('lib/posthog', () => ({ capture: (...a: unknown[]) => mockCapture(...a) }));

let mockEnabled = true;
jest.mock('../../../lib/calls/calls-flag', () => ({ useCallsEnabled: () => mockEnabled }));

let mockAvailability: any = null;
const mockAvailabilityArgs: unknown[][] = [];
jest.mock('../../../hooks/useCallAvailability', () => ({
  useCallAvailability: (...args: unknown[]) => {
    mockAvailabilityArgs.push(args);
    return { availability: mockAvailability, loading: false, refresh: jest.fn() };
  },
}));

import { useCallLauncher } from '../../../components/calls/use-call-launcher';

function Probe({ other = 'u2' }: { other?: string | null }) {
  const call = useCallLauncher({ bountyId: 'b1', otherUserId: other, otherName: 'Maria' });
  return <Text testID="can-show">{String(call.canShow)}</Text>;
}

const canShow = (props: React.ComponentProps<typeof Probe> = {}) => render(<Probe {...props} />).getByTestId('can-show').props.children;

beforeEach(() => {
  mockEnabled = true;
  mockAvailability = null;
  mockAvailabilityArgs.length = 0;
});

it('hidden while the flag is off, and the server is not even asked', () => {
  mockEnabled = false;
  mockAvailability = { allowed: true, reason: null, callerRole: 'poster' };
  expect(canShow()).toBe('false');
  expect(mockAvailabilityArgs.every(([b, o]) => b === null && o === null)).toBe(true);
});

it('hidden until the server answers', () => {
  expect(canShow()).toBe('false');
});

it('hidden without the other person', () => {
  mockAvailability = { allowed: true, reason: null, callerRole: 'poster' };
  expect(canShow({ other: null })).toBe('false');
});

it.each(['not_hired', 'job_closed', 'not_funded', 'not_participants', 'not_signed_in'])('hidden for %s', (reason) => {
  mockAvailability = { allowed: false, reason, callerRole: null };
  expect(canShow()).toBe('false');
});

it.each([null, 'caller_no_phone', 'recipient_no_phone', 'quiet_hours', 'dispute_open', 'unavailable'])(
  'shown for %s',
  (reason) => {
    mockAvailability = { allowed: reason === null, reason, callerRole: 'poster' };
    expect(canShow()).toBe('true');
  }
);

describe('usage analytics', () => {
  let open: (e: 'job_page') => void = () => {};
  function Job({ id }: { id: string }) {
    const call = useCallLauncher({ bountyId: id, otherUserId: 'u2', otherName: 'Maria', jobStatus: 'in_progress', hiredAt: null });
    open = call.open;
    return null;
  }
  beforeEach(() => mockCapture.mockClear());

  it('counts a shown button once per job, and says what a tap will meet', () => {
    mockAvailability = { allowed: false, reason: 'caller_no_phone', callerRole: 'hunter' };
    render(<Job id="job-a" />).rerender(<Job id="job-a" />);
    render(<Job id="job-a" />);
    expect(mockCapture.mock.calls).toEqual([
      ['call_button_shown', expect.objectContaining({ bounty_id: 'job-a', caller_role: 'hunter', job_status: 'in_progress', hours_since_hire: null, call_entry_point: 'job_page', call_availability: 'caller_no_phone' })],
    ]);
  });

  it('never counts a hidden button', () => {
    mockAvailability = { allowed: false, reason: 'not_hired', callerRole: 'hunter' };
    render(<Job id="job-b" />);
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it('records each tap', () => {
    mockAvailability = { allowed: true, reason: null, callerRole: 'poster' };
    render(<Job id="job-c" />);
    act(() => open('job_page'));
    expect(mockCapture).toHaveBeenLastCalledWith('call_button_tapped', expect.objectContaining({ bounty_id: 'job-c', caller_role: 'poster', call_availability: 'ready' }));
  });
});
