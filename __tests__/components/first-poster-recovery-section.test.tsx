/**
 * "First posters who left" on the admin Today screen: who to follow up with,
 * and recording that a person did. Nothing here contacts the poster.
 */
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { lightTheme } from '../../lib/themes/lightTheme';

const mockRpc = jest.fn();
const mockPush = jest.fn();
const mockTrack = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('../../hooks/use-app-theme', () => ({ useAppTheme: () => ({ theme: lightTheme }) }));
jest.mock('../../lib/supabase', () => ({ supabase: { rpc: (...a: unknown[]) => mockRpc(...a) } }));
jest.mock('../../lib/services/analytics-service', () => ({ analyticsService: { trackEvent: (...a: unknown[]) => mockTrack(...a) } }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));

import { FirstPosterRecoverySection } from '../../components/admin/FirstPosterRecoverySection';
import { sinceThenText, toRecovery } from '../../lib/admin/firstPosterRecoveryClient';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'r1',
  poster_id: 'p1',
  username: 'newposter',
  bounty_id: 'b1',
  title: 'Hold my merch line',
  posted_at: '2026-12-23T08:08:39Z',
  deleted_at: '2026-12-23T08:10:52Z',
  context: { hunters_notified: 21, applications: 0 },
  status: 'open',
  returned: false,
  returned_after_contact: false,
  ...over,
});

async function show(rows: unknown, error: unknown = null) {
  mockRpc.mockImplementation((name: string) =>
    Promise.resolve(name === 'admin_first_poster_recoveries' ? { data: rows, error } : { data: null, error: null })
  );
  const view = render(<FirstPosterRecoverySection reloadKey={1} />);
  await act(async () => {});
  return view;
}

beforeEach(() => jest.clearAllMocks());

it('shows who left, how fast, and what had happened', async () => {
  const view = await show([row()]);
  expect(view.getByText('@newposter')).toBeTruthy();
  expect(view.getByText(/Deleted their first bounty "Hold my merch line" 2 minutes after/)).toBeTruthy();
  expect(view.getByText(/21 hunters told · 0 applications/)).toBeTruthy();
  fireEvent.press(view.getByText('Open profile'));
  expect(mockPush).toHaveBeenCalledWith('/admin/user/p1');
});

it('records the contact and counts it, without the note or the name', async () => {
  const view = await show([row()]);
  fireEvent.press(view.getByText('I contacted them'));
  fireEvent.press(view.getByText('Phone or text'));
  fireEvent.changeText(view.getByLabelText('Note about the contact'), 'Wrong title, wants to repost');
  await act(async () => fireEvent.press(view.getByText('Save')));
  expect(mockRpc).toHaveBeenCalledWith('admin_update_first_poster_recovery', {
    p_id: 'r1',
    p_status: 'contacted',
    p_channel: 'phone',
    p_note: 'Wrong title, wants to repost',
  });
  expect(mockTrack).toHaveBeenCalledTimes(1);
  expect(mockTrack.mock.calls[0]).toEqual([
    'founder_outreach_completed',
    { recovery_id: 'r1', channel: 'phone', hours_since_deleted: expect.any(Number) },
  ]);
});

it('is not there when nobody left, or before the migration', async () => {
  expect((await show([])).toJSON()).toBeNull();
  expect((await show(null, { code: 'PGRST202', message: 'no function' })).toJSON()).toBeNull();
});

it('says so when it could not check', async () => {
  const view = await show(null, { code: '500', message: 'timeout' });
  await waitFor(() => expect(view.getByText(/Couldn't check first posters: timeout/)).toBeTruthy());
});

it.each([
  [{}, 'Not back since'],
  [{ returned: true }, 'Back in the app since, not posted again'],
  [{ returned: true, returned_after_contact: true, contacted_at: '2026-12-23T10:00:00Z' }, 'Back in the app since you got in touch, not posted again'],
  [{ reposted_at: '2026-12-24T10:00:00Z', contacted_at: '2026-12-23T10:00:00Z' }, 'Posted again after you got in touch'],
  [{ reposted_at: '2026-12-23T09:00:00Z', contacted_at: '2026-12-23T10:00:00Z' }, 'Posted again'],
])('says what happened since: %j', (over, text) => expect(sinceThenText(toRecovery(row(over)))).toBe(text));
