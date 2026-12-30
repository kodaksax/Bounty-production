/** #1354: the edit form changes the time and the photos, and only what was touched. */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Platform } from 'react-native';
import { BountyWhenField } from '../../components/bounty-when-field';
import { EditPostingModal } from '../../components/edit-posting-modal';
import type { Bounty } from '../../lib/services/database.types';

jest.mock('../../hooks/useBountyExactLocation', () => ({ useBountyExactLocation: () => ({ exact: null }) }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

let mockPickerProps: any = null;
jest.mock('@react-native-community/datetimepicker', () => ({
  __esModule: true,
  default: (props: any) => {
    mockPickerProps = props;
    return null;
  },
}));

let mockUpload: any = {};
let mockUploadOptions: any = null;
jest.mock('../../hooks/use-attachment-upload', () => ({
  useAttachmentUpload: (options: any) => {
    mockUploadOptions = options;
    return { isUploading: false, isPicking: false, filesDone: 0, filesTotal: 0, pickAttachment: jest.fn(), ...mockUpload };
  },
}));

const PHOTO = { id: 'p1', name: 'yard.jpg', uri: 'https://x/yard.jpg', remoteUri: 'https://x/yard.jpg', extra: 'kept' };
const SECOND = { id: 'p2', name: 'gate.jpg', uri: 'https://x/gate.jpg', remoteUri: 'https://x/gate.jpg' };
const bounty = {
  id: 'b1',
  title: 'Garden work',
  description: 'Weed the front beds',
  amount: 100,
  is_for_honor: false,
  location: '',
  status: 'open',
  poster_id: 'me',
  created_at: '2026-12-29T14:54:00Z',
  timeline: '',
  skills_required: '',
  schedule_type: 'scheduled',
  start_date: '2026-08-12T16:00:00Z',
  end_date: '2020-08-13T06:59:59Z',
  attachments_json: JSON.stringify([PHOTO, SECOND]),
} as unknown as Bounty;

const onSave = jest.fn(async () => {});
const onClose = jest.fn();
const open = () => render(<EditPostingModal visible bounty={bounty} onSave={onSave} onClose={onClose} />);
const save = async () => {
  fireEvent.press(screen.getByText('Save Changes'));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
};

const realOS = Platform.OS;
beforeEach(() => {
  jest.clearAllMocks();
  mockUpload = {};
  mockPickerProps = null;
});
afterEach(() => {
  Platform.OS = realOS;
});

it('says the time has passed, and a new one is all that is saved', async () => {
  open();
  expect(screen.getByText(/The time you set has passed/)).toBeTruthy();
  fireEvent.press(screen.getByLabelText('Tomorrow'));
  expect(screen.queryByText(/The time you set has passed/)).toBeNull();
  await save();
  const [updates] = onSave.mock.calls[0] as unknown as [Record<string, any>];
  expect(Object.keys(updates).sort()).toEqual(
    ['conditional_end_note', 'end_date', 'expiry_notified_at', 'is_time_sensitive', 'latest_arrival_time', 'schedule_type', 'start_date'].sort()
  );
  expect(new Date(updates.end_date).getTime()).toBeGreaterThan(Date.now());
});

it('saves nothing about time or photos when neither was touched', async () => {
  open();
  fireEvent.changeText(screen.getByDisplayValue('Garden work'), 'Garden tidy');
  await save();
  expect(onSave).toHaveBeenCalledWith({ title: 'Garden tidy' });
});

it('removing one photo keeps the other exactly as stored', async () => {
  open();
  fireEvent.press(screen.getByLabelText('Remove photo 2'));
  await save();
  expect(onSave).toHaveBeenCalledWith({ attachments: [PHOTO], attachments_json: JSON.stringify([PHOTO]) });
});

it('adding several photos at once keeps them all', async () => {
  open();
  const a = { id: 'n1', name: 'a.jpg', uri: 'https://x/a.jpg' };
  const b = { id: 'n2', name: 'b.jpg', uri: 'https://x/b.jpg' };
  act(() => {
    // Both from the same render, as a multi-select upload does.
    mockUploadOptions.onUploaded(a);
    mockUploadOptions.onUploaded(b);
  });
  await save();
  expect((onSave.mock.calls[0] as any)[0].attachments).toEqual([PHOTO, SECOND, a, b]);
});

it('waits for an upload before saving', () => {
  mockUpload = { isUploading: true };
  open();
  fireEvent.press(screen.getByText('Save Changes'));
  expect(onSave).not.toHaveBeenCalled();
});

describe('the calendar', () => {
  it('Android: cancelling it changes nothing; choosing a day does', () => {
    Platform.OS = 'android';
    const onChange = jest.fn();
    render(<BountyWhenField value={{}} onChange={onChange} />);
    fireEvent.press(screen.getByLabelText('Pick a date'));
    act(() => mockPickerProps.onChange({ type: 'dismissed' }, new Date()));
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.press(screen.getByLabelText('Pick a date'));
    const day = new Date(Date.now() + 5 * 86_400_000);
    act(() => mockPickerProps.onChange({ type: 'set' }, day));
    expect(onChange).toHaveBeenCalledWith({ scheduleType: 'scheduled', startDate: day.toISOString() });
  });
});
