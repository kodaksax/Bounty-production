/**
 * "I can't do this job any more" (app/bounty/[id]/cancel.tsx, #1202).
 *
 * The screen offered the helper the poster's reasons, told them to message the
 * poster without a way to, and left them stranded when a link had opened it.
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: jest.fn(() => true) };
jest.mock('expo-router', () => ({ useLocalSearchParams: () => ({ id: 'job-a' }), useRouter: () => mockRouter }));
let mockUserId = 'helper-1';
jest.mock('hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: mockUserId } } }) }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock('../../components/ui/keyboard-avoiding', () => ({
  KeyboardAwareScrollView: ({ children }: { children: React.ReactNode }) => children,
  KeyboardAvoidingScreen: ({ children }: { children: React.ReactNode }) => children,
}));
const mockGetBounty = jest.fn();
jest.mock('lib/services/bounty-service', () => ({ bountyService: { getById: (...a: unknown[]) => mockGetBounty(...a) } }));
const mockCreate = jest.fn();
jest.mock('lib/services/cancellation-service', () => ({
  cancellationService: { createCancellationRequest: (...a: unknown[]) => mockCreate(...a) },
}));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('lib/navigation/navigation-guard', () => ({ navigationGuard: { isBackSettling: () => false } }));

import CancellationRequestScreen from '../../app/bounty/[id]/cancel';

const JOB = {
  id: 'job-a', title: 'Paint the fence', status: 'in_progress', amount: 45, is_for_honor: false,
  poster_id: 'poster-1', user_id: 'poster-1', accepted_by: 'helper-1', username: 'Lee Wong',
};

const open = async (job: Record<string, unknown> | null = JOB) => {
  mockGetBounty.mockResolvedValue(job);
  render(<CancellationRequestScreen />);
  await act(async () => {});
};
const choose = (key: string) => fireEvent.press(screen.getByTestId(`cancel-reason-${key}`));
const send = async () => {
  await act(async () => {
    fireEvent.press(screen.getByTestId('cancel-send'));
  });
};
const title = () => screen.getAllByRole('header').map((h) => h.props.children).join(' ');

beforeEach(() => {
  jest.clearAllMocks();
  mockRouter.canGoBack.mockReturnValue(true);
  mockUserId = 'helper-1';
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  mockCreate.mockResolvedValue({ id: 'c1', status: 'pending' });
});

describe('asking', () => {
  it("offers the helper's reasons and names the poster", async () => {
    await open();
    expect(screen.getByText("I can't reach Lee")).toBeTruthy();
    expect(screen.queryByText('Posted by mistake')).toBeNull();
    expect(screen.queryByText('Changed my mind')).toBeNull();
    // The raw database status used to be printed here.
    expect(screen.queryByText(/in progress/i)).toBeNull();
  });

  it('waits for a reason, then sends it once however often it is tapped', async () => {
    await open();
    expect(screen.getByTestId('cancel-send').props.accessibilityState).toMatchObject({ disabled: true });
    choose('something_came_up');
    fireEvent.changeText(screen.getByTestId('cancel-note'), 'My car broke down.');

    let answer!: (v: unknown) => void;
    mockCreate.mockReturnValue(new Promise((r) => (answer = r)));
    const button = screen.getByTestId('cancel-send');
    fireEvent.press(button);
    fireEvent.press(button);
    expect(mockCreate.mock.calls).toEqual([
      ['job-a', 'helper-1', "Something came up and I can't do it. My car broke down.", 'something_came_up'],
    ]);
    await act(async () => answer({ id: 'c1', status: 'pending' }));
  });

  it('then says it is waiting on the poster, and can message them from there', async () => {
    await open();
    choose('cant_reach_poster');
    await send();
    expect(title()).toContain('Sent to Lee');
    expect(screen.getByText(/You're still on the bounty until Lee answers/)).toBeTruthy();
    fireEvent.press(screen.getByText('Message Lee'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/tabs/bounty-thread/[bountyId]',
      params: { bountyId: 'job-a', role: 'hunter' },
    });
  });

  it('a for-honor job the server ended on the spot says so', async () => {
    mockCreate.mockResolvedValue({ id: 'c1', status: 'accepted' });
    await open({ ...JOB, amount: 0, is_for_honor: true });
    choose('something_came_up');
    await send();
    expect(title()).toContain("You're off this bounty");
  });

  it('a for-honor job the server kept waiting (money is held on it) does not claim it ended', async () => {
    await open({ ...JOB, is_for_honor: true });
    choose('something_came_up');
    await send();
    expect(title()).toContain('Sent to Lee');
  });

  it('"I don\'t feel safe" offers a private way to tell Bounty, and tells the poster nothing of it', async () => {
    await open();
    choose('safety_concern');
    expect(screen.getByTestId('cancel-safety')).toBeTruthy();
    fireEvent.press(screen.getByTestId('cancel-tell-bounty'));
    expect(mockRouter.push).toHaveBeenCalledWith({
      pathname: '/support/contact',
      params: { entry: 'cancel', bountyId: 'job-a', bountyTitle: 'Paint the fence' },
    });
    await send();
    expect(mockCreate.mock.calls[0][2]).toBe("I can't finish this bounty.");
  });
});

describe('when sending goes wrong', () => {
  it('a lost reply is checked before anyone is told it failed', async () => {
    await open();
    choose('something_came_up');
    mockCreate.mockResolvedValue(null);
    mockGetBounty.mockResolvedValue({ ...JOB, status: 'cancellation_requested' });
    await send();
    expect(title()).toContain('Sent to Lee');
    expect(Alert.alert).not.toHaveBeenCalled();
  });

  it('a request that really did not arrive says nothing changed, and keeps what was typed', async () => {
    await open();
    choose('other');
    fireEvent.changeText(screen.getByTestId('cancel-note'), 'I moved away');
    mockCreate.mockResolvedValue(null);
    await send();
    expect(Alert.alert).toHaveBeenCalledWith("That didn't send", expect.stringContaining('Nothing changed'));
    expect(screen.getByTestId('cancel-note').props.value).toBe('I moved away');
  });

  it('offline: it never claims to know', async () => {
    await open();
    choose('something_came_up');
    mockCreate.mockResolvedValue(null);
    mockGetBounty.mockRejectedValue(new Error('Network request failed'));
    await send();
    expect(Alert.alert).toHaveBeenCalledWith("We couldn't check that it was sent", expect.any(String));
  });
});

describe('a way out of every page', () => {
  const PAGES: [string, Record<string, unknown> | null, string][] = [
    ['the request itself', JOB, 'helper-1'],
    ['already asked', { ...JOB, status: 'cancellation_requested' }, 'helper-1'],
    ['already cancelled', { ...JOB, status: 'cancelled' }, 'helper-1'],
    ['already finished', { ...JOB, status: 'completed' }, 'helper-1'],
    ['not their job to cancel', JOB, 'poster-1'],
    ['no such job', null, 'helper-1'],
  ];

  it.each(PAGES)('%s: Back works when a link opened the page', async (_name, job, viewer) => {
    mockUserId = viewer;
    mockRouter.canGoBack.mockReturnValue(false);
    await open(job);
    fireEvent.press(screen.getByTestId('flow-back'));
    expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/bounty/[id]', params: { id: 'job-a' } });
    expect(mockRouter.back).not.toHaveBeenCalled();
  });

  it('with a page underneath, Back returns to it', async () => {
    await open();
    fireEvent.press(screen.getByTestId('flow-back'));
    expect(mockRouter.back).toHaveBeenCalledTimes(1);
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('a failed load offers both Try again and a way back', async () => {
    mockGetBounty.mockRejectedValue(new Error('Network request failed'));
    render(<CancellationRequestScreen />);
    await waitFor(() => expect(screen.getByText("We couldn't load this bounty")).toBeTruthy());
    expect(screen.getByText('Try again')).toBeTruthy();
    expect(screen.getByText('Go back')).toBeTruthy();
  });
});

describe('a poster who lands here', () => {
  beforeEach(() => {
    mockUserId = 'poster-1';
  });

  it('is told to answer the request, not to wait for themselves', async () => {
    await open({ ...JOB, status: 'cancellation_requested' });
    const page = screen.getByTestId('panel-primary');
    expect(within(page).getByText('Answer the request')).toBeTruthy();
    fireEvent.press(page);
    expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/bounty/[id]/cancellation-response', params: { id: 'job-a' } });
  });

  it('with the job under way, is sent to the report that can settle the money', async () => {
    await open();
    expect(screen.queryByTestId('cancel-send')).toBeNull();
    fireEvent.press(screen.getByText('Report a problem'));
    expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/bounty/[id]/dispute', params: { id: 'job-a' } });
  });
});
