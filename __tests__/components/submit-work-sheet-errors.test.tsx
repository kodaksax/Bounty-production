/**
 * The job thread's "Submit your work" sheet
 * (components/bounty-inbox/submit-work-sheet.tsx) error handling:
 *  - HUN-11: the note and photos survive closing and reopening the sheet;
 *    they start over only after the work was sent. Closing is held while the
 *    work is sending.
 *  - HUN-10: Send waits for uploads; a pick where some photos didn't upload
 *    says so once.
 *  - HUN-09: a refusal the server gives (job cancelled) is said in plain
 *    words and never reported as sent.
 *  - HUN-04: uploads must be remote; proof that only exists on this device
 *    is not sent.
 */
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import React from 'react';
import { Alert } from 'react-native';

const mockPick = jest.fn();
const mockSubmit = jest.fn();
const mockGetSubmission = jest.fn();
let mockUploading = false;
let mockUploadOptions: any = null;

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-image', () => ({ Image: () => null }));
jest.mock('../../components/ui/keyboard-avoiding', () => {
  const { View } = require('react-native');
  return { KeyboardAvoidingScreen: ({ children }: any) => <View>{children}</View> };
});
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: (options: any) => {
    mockUploadOptions = options;
    return { pickAttachment: () => mockPick(options), isUploading: mockUploading, isPicking: false };
  },
}));
jest.mock('../../lib/services/completion-service', () => ({
  completionService: {
    getSubmission: (...a: unknown[]) => mockGetSubmission(...a),
    submitCompletion: (...a: unknown[]) => mockSubmit(...a),
  },
}));

import { SubmitWorkSheet } from '../../components/bounty-inbox/submit-work-sheet';

const onClose = jest.fn();
const onSubmitted = jest.fn();

function sheet(props: Partial<React.ComponentProps<typeof SubmitWorkSheet>> = {}) {
  return (
    <SubmitWorkSheet
      visible
      bountyId="b1"
      bountyTitle="Paint the fence"
      hunterId="hunter-1"
      hasDispute={false}
      onClose={onClose}
      onSubmitted={onSubmitted}
      {...props}
    />
  );
}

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
const note = () => screen.getByLabelText('Completion message');

beforeEach(() => {
  (Alert.alert as jest.Mock).mockClear();
  onClose.mockReset();
  onSubmitted.mockReset();
  mockUploading = false;
  mockUploadOptions = null;
  mockPick.mockReset().mockResolvedValue(null);
  mockGetSubmission.mockReset().mockResolvedValue(null);
  mockSubmit.mockReset().mockResolvedValue({ id: 's1', status: 'pending' });
});

describe('the draft (HUN-11)', () => {
  it('survives closing and reopening the sheet', () => {
    const view = render(sheet());
    fireEvent.changeText(note(), 'Two coats, edges done');
    view.rerender(sheet({ visible: false }));
    view.rerender(sheet({ visible: true }));
    expect(note().props.value).toBe('Two coats, edges done');
  });

  it('starts from the version the poster sent back, and again after the work was sent', async () => {
    const sentBack = { message: 'Earlier note', proofItems: [], sentAt: '2026-12-01T10:00:00Z' };
    const view = render(sheet({ sentBack }));
    await act(async () => {});
    expect(note().props.value).toBe('Earlier note');
    fireEvent.changeText(note(), 'Fixed the corner');
    await act(async () => fireEvent.press(screen.getByLabelText('Send for review')));
    await act(async () => press(lastAlert(), 'Send without photos'));
    expect(mockSubmit).toHaveBeenCalledWith(expect.objectContaining({ message: 'Fixed the corner' }));
    expect(onSubmitted).toHaveBeenCalledTimes(1);
    view.rerender(sheet({ visible: false, sentBack }));
    view.rerender(sheet({ visible: true, sentBack }));
    await act(async () => {});
    expect(note().props.value).toBe('Earlier note');
  });

  it('cannot be closed while the work is sending', async () => {
    let finish!: (v: unknown) => void;
    mockSubmit.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(sheet());
    fireEvent.changeText(note(), 'Done');
    await act(async () => fireEvent.press(screen.getByLabelText('Send for review')));
    await act(async () => { void press(lastAlert(), 'Send without photos'); });

    for (const close of screen.getAllByLabelText('Close')) fireEvent.press(close);
    act(() => screen.UNSAFE_getByType('Modal' as any).props.onRequestClose());
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => finish({ id: 's1', status: 'pending' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('uploads (HUN-10 / HUN-04)', () => {
  it('requires remote uploads', () => {
    render(sheet());
    expect(mockUploadOptions).toEqual(expect.objectContaining({ requireRemote: true }));
  });

  it('Send waits while a photo is uploading', async () => {
    mockUploading = true;
    render(sheet());
    fireEvent.changeText(note(), 'Done');
    const send = screen.getByLabelText('Send for review');
    expect(send.props.disabled).toBe(true);
    expect(screen.getByText('Uploading photo…')).toBeTruthy();
    await act(async () => send.props.onPress());
    expect(mockGetSubmission).not.toHaveBeenCalled();
    expect(mockSubmit).not.toHaveBeenCalled();
  });

  it('says once that some photos in a pick did not upload', async () => {
    mockPick.mockImplementation(async (options: any) => {
      options.onError(new Error('"b.jpg" could not be uploaded.'));
      return [{ id: 'a1', name: 'a.jpg', uri: 'file:///a.jpg', remoteUri: 'https://cdn.example.com/a.jpg', mimeType: 'image/jpeg' }];
    });
    render(sheet());
    await act(async () => fireEvent.press(screen.getByLabelText('Add proof')));
    expect(alerts()).toHaveLength(1);
    expect(lastAlert().title).toBe("A photo didn't upload");
    expect(screen.getByLabelText('Remove a.jpg')).toBeTruthy();
  });

  it('does not send proof that only exists on this device', async () => {
    render(sheet({
      sentBack: {
        message: 'Again',
        proofItems: [{ id: 'old', type: 'image', name: 'old.jpg', url: 'attachment-cache-bounties/b1/proofs/old.jpg' }],
      },
    }));
    await act(async () => {});
    await act(async () => fireEvent.press(screen.getByLabelText('Send for review')));
    expect(lastAlert().title).toBe("A photo didn't upload");
    expect(mockSubmit).not.toHaveBeenCalled();
    await act(async () => press(lastAlert(), 'Remove it'));
    expect(screen.queryByLabelText('Remove old.jpg')).toBeNull();
  });
});

describe('a refused send (HUN-09)', () => {
  it('a cancelled job is said in plain words, not reported as sent, and the draft is kept', async () => {
    mockSubmit.mockRejectedValue(Object.assign(new Error('submission_requires_in_progress_bounty: cancelled'), { code: '42501' }));
    const view = render(sheet());
    fireEvent.changeText(note(), 'All painted');
    await act(async () => fireEvent.press(screen.getByLabelText('Send for review')));
    await act(async () => press(lastAlert(), 'Send without photos'));

    expect(lastAlert().title).toBe('This job was cancelled');
    expect(onSubmitted).not.toHaveBeenCalled();
    await act(async () => press(lastAlert(), 'OK'));
    expect(onClose).toHaveBeenCalledTimes(1);

    view.rerender(sheet({ visible: false }));
    view.rerender(sheet({ visible: true }));
    expect(note().props.value).toBe('All painted');
  });

  it('a generic failure is not reported as sent and keeps the draft', async () => {
    mockSubmit.mockRejectedValue(new Error('Internal server error'));
    render(sheet());
    fireEvent.changeText(note(), 'All painted');
    await act(async () => fireEvent.press(screen.getByLabelText('Send for review')));
    await act(async () => press(lastAlert(), 'Send without photos'));
    expect(lastAlert().title).toBe("That didn't send");
    expect(onSubmitted).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(note().props.value).toBe('All painted');
  });
});
