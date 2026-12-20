/**
 * "Tell <poster> it's done" (H.8, app/in-progress/[bountyId]/hunter/
 * review-and-verify.tsx) error handling:
 *  - HUN-04: photos that only reached this device are never sent as proof.
 *  - HUN-09: a refusal the server gives (job cancelled) is said in plain
 *    words, the job is read again, and the note stays.
 *  - HUN-20: one message for a pick where some photos didn't upload.
 *  - HUN-21: the send runs once however often it's confirmed.
 * Mocks as hunter-send-work-colors.test.tsx.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

const mockReplace = jest.fn();
const mockRefresh = jest.fn();
const mockSubmit = jest.fn();
const mockGetSubmission = jest.fn();
const mockPick = jest.fn();
let mockUploadOptions: any = null;

jest.mock('expo-router', () => ({
  useFocusEffect: jest.fn(),
  useLocalSearchParams: () => ({ bountyId: 'b1' }),
  useRouter: () => ({ push: jest.fn(), replace: mockReplace, back: jest.fn() }),
}));
jest.mock('../../hooks/useSafeBack', () => ({ FEED_FALLBACK: '/', useSafeBack: () => jest.fn() }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
  SafeAreaView: ({ children, style, testID }: any) => {
    const { View } = require('react-native');
    return <View style={style} testID={testID}>{children}</View>;
  },
}));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  const { ScrollView, View } = require('react-native');
  return {
    KeyboardAvoidingScreen: ({ children }: any) => <View>{children}</View>,
    KeyboardAwareScrollView: (props: any) => <ScrollView {...props} />,
  };
});
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/ui/skeleton-loaders', () => ({ HunterDashboardSkeleton: () => null }));
jest.mock('../../components/workflow-dispute-modal', () => ({ WorkflowDisputeModal: () => null }));
jest.mock('../../components/ui/dispute-frozen-banner', () => ({ DisputeFrozenBanner: () => null }));
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: (options: any) => {
    mockUploadOptions = options;
    return { pickAttachment: () => mockPick(options), isUploading: false, isPicking: false };
  },
}));
jest.mock('../../hooks/use-auth-context', () => ({ useAuthContext: () => ({ session: { user: { id: 'hunter-1' } } }) }));
jest.mock('../../hooks/useBountyLifecycle', () => ({
  useBountyLifecycle: () => ({ otherParty: { name: 'Lee' }, refresh: mockRefresh }),
}));
jest.mock('../../lib/utils/data-utils', () => ({ getCurrentUserId: () => 'hunter-1' }));
jest.mock('../../lib/services/bounty-service', () => ({
  bountyService: { getById: jest.fn(async () => ({ id: 'b1', title: 'Mow', amount: 30, is_for_honor: false, poster_id: 'p1', status: 'in_progress' })) },
}));
jest.mock('../../lib/services/bounty-request-service', () => ({
  bountyRequestService: { getAll: jest.fn(async () => [{ id: 'r1', status: 'accepted' }]) },
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: {
    getSubmission: (...a: unknown[]) => mockGetSubmission(...a),
    submitCompletion: (...a: unknown[]) => mockSubmit(...a),
  },
}));
jest.mock('../../lib/services/dispute-service', () => ({
  disputeService: { getDisputeByBountyId: jest.fn(async () => null) },
}));

import HunterReviewAndVerifyScreen from '../../app/in-progress/[bountyId]/hunter/review-and-verify';

function alerts() {
  return (Alert.alert as jest.Mock).mock.calls.map(([title, message, buttons]) => ({ title, message, buttons: buttons ?? [] }));
}
function lastAlert() {
  const all = alerts();
  return all[all.length - 1];
}
function press(alert: { buttons: any[] }, text: string) {
  const button = alert.buttons.find((b) => b.text === text);
  if (!button) throw new Error(`No "${text}" button`);
  return button.onPress?.();
}

async function renderScreen() {
  render(<HunterReviewAndVerifyScreen />);
  await waitFor(() => expect(screen.getByTestId('hunter-send-work')).toBeTruthy());
}

beforeEach(() => {
  jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  // jest.setup's react-native mock already makes Alert.alert a jest.fn, which
  // spyOn reuses: start every test from no calls.
  (Alert.alert as jest.Mock).mockClear();
  mockReplace.mockReset();
  mockRefresh.mockReset().mockResolvedValue(undefined);
  mockSubmit.mockReset().mockResolvedValue({ id: 's1', status: 'pending' });
  mockGetSubmission.mockReset().mockResolvedValue(null);
  mockPick.mockReset().mockResolvedValue(null);
  mockUploadOptions = null;
});

afterEach(() => jest.restoreAllMocks());

describe('proof that never uploaded (HUN-04)', () => {
  it('uploads require a remote URL (a device-cache fallback is a failure)', async () => {
    await renderScreen();
    expect(mockUploadOptions).toEqual(expect.objectContaining({ requireRemote: true }));
  });

  it('a carried-over photo with an on-device address blocks the send until removed', async () => {
    mockGetSubmission.mockResolvedValue({
      bounty_id: 'b1',
      hunter_id: 'hunter-1',
      status: 'revision_requested',
      message: 'First try',
      proof_items: [
        { id: 'ok', type: 'image', name: 'ok.jpg', url: 'https://cdn.example.com/ok.jpg' },
        { id: 'local', type: 'image', name: 'local.jpg', url: 'attachment-cache-proofs/local.jpg' },
      ],
    });
    await renderScreen();
    await waitFor(() => expect(screen.getByText('Photos (2)')).toBeTruthy());

    await act(async () => fireEvent.press(screen.getByTestId('send-work')));
    expect(lastAlert().title).toBe("A photo didn't upload");
    expect(lastAlert().message).toMatch(/^Lee couldn't see it/);
    expect(mockSubmit).not.toHaveBeenCalled();

    await act(async () => press(lastAlert(), 'Remove it'));
    expect(screen.getByText('Photos (1)')).toBeTruthy();
    // With a photo attached there is nothing left to ask.
    const asked = alerts().length;
    await act(async () => fireEvent.press(screen.getByTestId('send-work')));
    expect(alerts()).toHaveLength(asked);
    expect(mockSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ proof_items: [expect.objectContaining({ id: 'ok' })] })
    );
  });
});

describe('a refused send (HUN-09)', () => {
  it('a cancelled job is said in plain words; the job is read again and the note stays', async () => {
    mockSubmit.mockRejectedValue(Object.assign(new Error('submission_requires_in_progress_bounty: cancelled'), { code: '42501' }));
    await renderScreen();
    fireEvent.changeText(screen.getByLabelText('Note for Lee'), 'All done');
    await act(async () => fireEvent.press(screen.getByTestId('send-work')));
    await act(async () => press(lastAlert(), 'Send without photos'));

    expect(lastAlert().title).toBe('This job was cancelled');
    expect(lastAlert().message).toBe("Your work wasn't sent because the job was cancelled.");
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Note for Lee').props.value).toBe('All done');

    // "See the job" opens the job as it stands now.
    await act(async () => press(lastAlert(), 'See the job'));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/in-progress/[bountyId]/hunter', params: { bountyId: 'b1' } });
  });
});

describe('double confirm (HUN-21)', () => {
  it('sends once', async () => {
    let finish!: (v: unknown) => void;
    mockSubmit.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await renderScreen();
    fireEvent.changeText(screen.getByLabelText('Note for Lee'), 'All done');
    await act(async () => fireEvent.press(screen.getByTestId('send-work')));
    const confirm = lastAlert();
    await act(async () => {
      void press(confirm, 'Send without photos');
      void press(confirm, 'Send without photos');
    });
    expect(mockSubmit).toHaveBeenCalledTimes(1);
    await act(async () => finish({ id: 's1', status: 'pending' }));
    expect(mockReplace).toHaveBeenCalledTimes(1);
  });
});

describe('upload messages (HUN-20)', () => {
  it('one message when some photos in a pick did not upload', async () => {
    mockPick.mockImplementation(async (options: any) => {
      const att = { id: 'a1', name: 'a.jpg', uri: 'file:///a.jpg', remoteUri: 'https://cdn.example.com/a.jpg', mimeType: 'image/jpeg' };
      options.onError(new Error('"b.jpg" could not be uploaded. Check your connection and try again.'));
      options.onError(new Error('"c.jpg" could not be uploaded. Check your connection and try again.'));
      options.onUploaded(att);
      return [att];
    });
    await renderScreen();
    await act(async () => fireEvent.press(screen.getByText('Add photo')));
    expect(alerts()).toHaveLength(1);
    expect(lastAlert().title).toBe("2 photos didn't upload");
    expect(screen.getByText('Photos (1)')).toBeTruthy();
  });

  it("adds nothing of its own when nothing uploaded (the upload hook says why)", async () => {
    mockPick.mockImplementation(async (options: any) => {
      options.onError(new Error('upload failed'));
      return null;
    });
    await renderScreen();
    await act(async () => fireEvent.press(screen.getByText('Add photo')));
    expect(alerts()).toHaveLength(0);
  });
});
