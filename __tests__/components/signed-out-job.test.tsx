/**
 * A shared job link opened signed out (#1165). It used to read "You're offline
 * or the connection dropped", with a retry that could never work.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import * as React from 'react';

const JOB = '11111111-1111-4111-8111-111111111111';
const mockRouter = { push: jest.fn(), replace: jest.fn(), back: jest.fn(), canGoBack: () => false };
let mockAuth: Record<string, unknown> = {};
const mockPreview = jest.fn();
const mockRemember = jest.fn();
const mockRead = jest.fn();
const mockClear = jest.fn();
const mockGetById = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => ({ id: '11111111-1111-4111-8111-111111111111' }),
  useRouter: () => mockRouter,
  useFocusEffect: () => {},
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children?: React.ReactNode }) => require('react').createElement('View', {}, children),
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => mockAuth }));
jest.mock('../../lib/services/shared-job-preview', () => ({ fetchSharedJobPreview: (...a: unknown[]) => mockPreview(...a) }));
jest.mock('../../lib/storage/pending-job-link', () => ({
  rememberPendingJobLink: (...a: unknown[]) => mockRemember(...a),
  readPendingJobLink: (...a: unknown[]) => mockRead(...a),
  clearPendingJobLink: (...a: unknown[]) => mockClear(...a),
}));
jest.mock('../../lib/services/bounty-service', () => ({ bountyService: { getById: (...a: unknown[]) => mockGetById(...a) } }));
jest.mock('../../lib/services/bounty-request-service', () => ({ bountyRequestService: { getAll: jest.fn(async () => []) } }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: jest.fn() } }));

import BountyDetailRouter from '../../app/bounty/[id]/index';
import { PendingJobLinkOpener } from '../../components/pending-job-link-opener';

const SIGNED_OUT = { session: null, isLoading: false, isAuthStale: false, attemptRefresh: jest.fn() };
const COUCH = { title: 'Move a couch', amount: 40, isForHonor: false, location: 'Austin, TX', open: true };

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth = SIGNED_OUT;
  mockPreview.mockResolvedValue(COUCH);
  mockRemember.mockResolvedValue(undefined);
  mockRead.mockResolvedValue(null);
});

describe('a shared job link, signed out', () => {
  it('shows the job and how to get to it, never "offline"', async () => {
    const screen = render(<BountyDetailRouter />);
    await waitFor(() => expect(screen.getByText('Move a couch')).toBeTruthy());
    expect(screen.getByText('$40 · Austin, TX')).toBeTruthy();
    expect(screen.getByText(/create a free account/)).toBeTruthy();
    expect(screen.queryByText(/offline/i)).toBeNull();
    // The read that was always refused isn't made.
    expect(mockGetById).not.toHaveBeenCalled();
  });

  it('remembers the job, then goes to sign in', async () => {
    const screen = render(<BountyDetailRouter />);
    await waitFor(() => screen.getByText('Move a couch'));
    await act(async () => fireEvent.press(screen.getByTestId('signed-out-job-sign-in')));
    expect(mockRemember).toHaveBeenCalledWith(JOB);
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
    expect(mockRemember.mock.invocationCallOrder[0]).toBeLessThan(mockRouter.replace.mock.invocationCallOrder[0]);
  });

  it('still works when the job’s facts can’t be fetched', async () => {
    mockPreview.mockResolvedValue(null);
    const screen = render(<BountyDetailRouter />);
    await waitFor(() => expect(screen.getByText('Someone shared a job with you')).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByTestId('signed-out-job-sign-in')));
    expect(mockRemember).toHaveBeenCalledWith(JOB);
  });

  it.each([
    ['closed', { ...COUCH, open: false }, /isn’t taking offers any more/],
    ['gone', 'gone', /isn’t available any more/],
  ])('a %s job says so and isn’t brought back after signing in', async (_label, preview, text) => {
    mockPreview.mockResolvedValue(preview);
    const screen = render(<BountyDetailRouter />);
    await waitFor(() => expect(screen.getByText(text)).toBeTruthy());
    await act(async () => fireEvent.press(screen.getByTestId('signed-out-job-sign-in')));
    expect(mockRemember).not.toHaveBeenCalled();
    expect(mockRouter.replace).toHaveBeenCalledWith('/');
  });

  it('a session that could not be restored is a connection problem, with a retry that retries it', async () => {
    mockAuth = { ...SIGNED_OUT, isAuthStale: true };
    const screen = render(<BountyDetailRouter />);
    await waitFor(() => expect(screen.getByText("Couldn't open this bounty")).toBeTruthy());
    fireEvent.press(screen.getByText('Try again'));
    expect(SIGNED_OUT.attemptRefresh).toHaveBeenCalledTimes(1);
    expect(mockPreview).not.toHaveBeenCalled();
  });

  it('signed in, the link works as before', async () => {
    mockAuth = { ...SIGNED_OUT, session: { user: { id: 'me' } } };
    mockGetById.mockResolvedValue({ id: JOB, status: 'open', poster_id: 'sam', title: 'Move a couch' });
    render(<BountyDetailRouter />);
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith({ pathname: '/bounty/[id]/public', params: { id: JOB } }));
    expect(mockPreview).not.toHaveBeenCalled();
  });
});

describe('once they are in', () => {
  it('the job opens on top of the app, once', async () => {
    mockRead.mockResolvedValue(JOB);
    render(<PendingJobLinkOpener />);
    await waitFor(() => expect(mockRouter.push).toHaveBeenCalledWith({ pathname: '/bounty/[id]', params: { id: JOB, source: 'shared_link' } }));
    expect(mockClear).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).toHaveBeenCalledTimes(1);
  });

  it('nothing happens when no link was waiting', async () => {
    render(<PendingJobLinkOpener />);
    await act(async () => {});
    expect(mockRouter.push).not.toHaveBeenCalled();
  });

  it('the tab shell opens it, and a cold-start link waits for the root gate', () => {
    const { readFileSync } = jest.requireActual('fs') as typeof import('fs');
    const { join } = jest.requireActual('path') as typeof import('path');
    const read = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8');
    expect(read('app/tabs/bounty-app.tsx')).toContain('<PendingJobLinkOpener />');
    const layout = read('app/_layout.tsx');
    const gate = layout.slice(layout.indexOf('const BranchDeepLinkGate'), layout.indexOf('// Lightweight gate component'));
    expect(gate).toMatch(/openDeepLink\(path, \(target\) => \{/);
    expect(gate).not.toMatch(/router\.push\(path/);
  });
});
