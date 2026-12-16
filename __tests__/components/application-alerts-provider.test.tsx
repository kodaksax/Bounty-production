/**
 * Someone applies while the poster is elsewhere in the app: one banner, a
 * badge that counts them until they are looked at, and nothing said twice.
 */
import { act, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { AppState } from 'react-native';

const mockStored = new Map<string, string>();
jest.mock('../../lib/storage', () => ({
  storage: {
    getItem: jest.fn(async (k: string) => mockStored.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => void mockStored.set(k, v)),
  },
}));

let mockUser: string | null = 'me';
jest.mock('../../hooks/useValidUserId', () => ({ useValidUserId: () => mockUser }));

let mockLive: { watch: { table: string; filter: string }[]; onChange: () => void; enabled?: boolean };
jest.mock('../../hooks/useRealtimeRefresh', () => ({
  useRealtimeRefresh: (args: any) => {
    mockLive = args;
  },
}));

const mockSnapshot = jest.fn();
jest.mock('../../lib/services/application-alert-service', () => ({
  fetchApplicationSnapshot: (...a: unknown[]) => mockSnapshot(...a),
}));
const mockPeople = jest.fn();
jest.mock('../../lib/services/public-names', () => ({
  fetchPublicPeople: (...a: unknown[]) => mockPeople(...a),
}));
const mockPrefs = jest.fn();
jest.mock('../../lib/services/notification-service', () => ({
  notificationService: { getChannelPreferences: () => mockPrefs() },
}));
let mockNotifications: any[] = [];
const mockMarkAsRead = jest.fn();
jest.mock('../../lib/context/notification-context', () => ({
  useNotifications: () => ({ notifications: mockNotifications, markAsRead: mockMarkAsRead }),
}));

import {
  clearAlertState,
  inAppBannerCovers,
  markApplicationSeen,
  requestApplicationCheck,
} from '../../lib/applications/application-alert-store';
import {
  useApplicationAlerts,
  type ApplicationAlertsValue,
} from '../../lib/applications/application-alerts-context';
import { ApplicationAlertsProvider } from '../../providers/application-alerts-provider';

const application = (id: string, bountyId = 'couch', over = {}) => ({
  id,
  bountyId,
  bountyTitle: 'Move a couch',
  hunterId: `h-${id}`,
  createdAt: '2026-12-15T00:00:00Z',
  answered: false,
  ...over,
});
const saved = (pending: unknown[], chosen: unknown[] = []) => ({ pending, chosen });

let seenValue: ApplicationAlertsValue;
function Probe() {
  seenValue = useApplicationAlerts();
  return null;
}
const tree = () => (
  <ApplicationAlertsProvider>
    <Probe />
  </ApplicationAlertsProvider>
);
const settle = () => act(async () => void (await new Promise(r => setTimeout(r, 0))));
const people = () => seenValue.alert?.items.map(i => i.id);

async function start(existing: unknown[] = []) {
  mockSnapshot.mockResolvedValue(saved(existing));
  const view = render(tree());
  await settle();
  return view;
}
async function event(pending: unknown[], chosen: unknown[] = []) {
  mockSnapshot.mockResolvedValue(saved(pending, chosen));
  act(() => mockLive.onChange());
  await settle();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStored.clear();
  clearAlertState();
  mockUser = 'me';
  mockNotifications = [];
  (AppState as any).currentState = 'active';
  mockPrefs.mockResolvedValue({});
  mockPeople.mockImplementation(async (ids: string[]) =>
    new Map(ids.filter(Boolean).map(id => [id, { name: id.replace('h-', 'Hunter '), avatar: null }]))
  );
});

it('listens for applications to this poster, and to this hunter, on every screen', async () => {
  await start();
  expect(mockLive.enabled).toBe(true);
  expect(mockLive.watch).toEqual([
    { table: 'bounty_requests', filter: 'poster_id=eq.me' },
    { table: 'bounty_requests', filter: 'hunter_id=eq.me' },
  ]);
});

it('announces a saved application once, and counts it', async () => {
  await start();
  expect(seenValue.alert).toBeNull();
  await event([application('r1')]);
  expect(seenValue.alert?.items[0]).toMatchObject({ id: 'r1', name: 'Hunter r1', bountyTitle: 'Move a couch' });
  expect(seenValue.newCount).toBe(1);
  expect(seenValue.applicantsByBounty.get('couch')).toBe(1);

  act(() => seenValue.dismissAlert());
  await event([application('r1')]); // the same event again
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(1);
});

it('two events at once still make one banner', async () => {
  await start();
  mockSnapshot.mockResolvedValue(saved([application('r1')]));
  act(() => {
    mockLive.onChange();
    mockLive.onChange();
    requestApplicationCheck();
  });
  await settle();
  expect(people()).toEqual(['r1']);
  act(() => seenValue.dismissAlert());
  await settle();
  expect(seenValue.alert).toBeNull();
});

it('several people close together join the banner that is up', async () => {
  await start();
  await event([application('r1')]);
  await event([application('r3', 'leaves'), application('r2'), application('r1')]);
  expect(people()).toEqual(['r3', 'r2', 'r1']);
  expect(seenValue.newCount).toBe(3);
  expect(Object.fromEntries(seenValue.newByBounty)).toEqual({ couch: 2, leaves: 1 });
});

it('looking at one takes it off the badge, the banner and the bell', async () => {
  const view = await start();
  mockNotifications = [
    { id: 'n1', type: 'application', read: false, count: 1, data: { requestId: 'r1' } },
    { id: 'n2', type: 'application', read: false, count: 1, data: { requestId: 'r2' } },
    { id: 'n3', type: 'message', read: false, count: 1, data: {} },
  ];
  await event([application('r2'), application('r1')]);
  act(() => markApplicationSeen('r1'));
  await settle();
  expect(seenValue.newCount).toBe(1);
  expect(people()).toEqual(['r2']);
  expect(seenValue.applicantsByBounty.get('couch')).toBe(2); // still waiting for an answer
  expect(mockMarkAsRead).toHaveBeenCalledTimes(1);
  expect(mockMarkAsRead).toHaveBeenCalledWith(['n1']);
  view.rerender(tree());
  await settle();
  expect(mockMarkAsRead).toHaveBeenCalledTimes(1);
});

it('a withdrawn application leaves the banner and the badge', async () => {
  await start();
  await event([application('r1')]);
  await event([]);
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(0);
});

it('someone the poster already wrote to is not news', async () => {
  await start();
  await event([application('r1', 'couch', { answered: true })]);
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(0);
  expect(seenValue.applicantsByBounty.get('couch')).toBe(1);
});

it('first time on a device: those already waiting count but are not announced', async () => {
  await start([application('old')]);
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(1);
});

it('announces what came while the app was closed, and never repeats it', async () => {
  (await start()).unmount();
  clearAlertState();
  const second = await start([application('r1')]);
  expect(people()).toEqual(['r1']);
  second.unmount();
  clearAlertState();
  await start([application('r1')]);
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(1);
});

it('holds the banner while nobody is looking', async () => {
  await start();
  (AppState as any).currentState = 'background';
  await event([application('r1')]);
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(1);
  (AppState as any).currentState = 'active';
  await event([application('r1')]);
  expect(people()).toEqual(['r1']);
});

it('tells a hunter they were chosen', async () => {
  await start();
  await event([], [{ id: 'mine', bountyId: 'couch', bountyTitle: 'Move a couch', posterId: 'h-Rob' }]);
  expect(seenValue.alert).toMatchObject({ kind: 'chosen', items: [{ name: 'Hunter Rob' }] });
  expect(seenValue.newCount).toBe(0);
});

it('respects the Notifications setting: no banner, the system one is not held back, the badge stays', async () => {
  mockPrefs.mockResolvedValue({ 'marketplace:in_app': false });
  await start();
  await event([application('r1')]);
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(1);
  expect(inAppBannerCovers({ type: 'application' })).toBe(false);
});

it('a failed name lookup still announces the application', async () => {
  mockPeople.mockRejectedValue(new Error('offline'));
  await start();
  await event([application('r1')]);
  expect(seenValue.alert?.items[0].name).toBeNull();
});

it('a failed read keeps what is shown, then tries again', async () => {
  await start([application('old')]);
  jest.useFakeTimers();
  try {
    mockSnapshot.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      mockLive.onChange();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(seenValue.newCount).toBe(1);
    mockSnapshot.mockResolvedValue(saved([application('r1'), application('old')]));
    await act(async () => {
      await jest.advanceTimersByTimeAsync(5000);
    });
  } finally {
    jest.useRealTimers();
  }
  await waitFor(() => expect(people()).toEqual(['r1']));
});

it('shows nothing of the previous account after switching', async () => {
  const view = await start();
  await event([application('r1')]);
  expect(seenValue.newCount).toBe(1);
  mockUser = null;
  view.rerender(tree());
  await settle();
  expect(seenValue.alert).toBeNull();
  expect(seenValue.newCount).toBe(0);
  expect(mockLive.enabled).toBe(false);
});
