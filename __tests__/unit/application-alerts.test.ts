/** What a new application says, and what keeps it from being said twice. */
const mockStored = new Map<string, string>();
jest.mock('../../lib/storage', () => ({
  storage: {
    getItem: jest.fn(async (k: string) => mockStored.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => void mockStored.set(k, v)),
  },
}));

import {
  alertContent,
  countByBounty,
  enqueueAlert,
  newApplications,
  pruneAlerts,
  type AlertItem,
  type ApplicationAlert,
  type PendingApplication,
} from '../../lib/applications/application-alerts';
import {
  clearAlertState,
  getSeenApplications,
  inAppBannerCovers,
  loadAlertState,
  markAnnounced,
  markApplicationSeen,
  setApplicationBannerReady,
  subscribeToSeenApplications,
} from '../../lib/applications/application-alert-store';

const item = (id: string, name: string | null = id, bountyId = 'couch'): AlertItem => ({
  id,
  bountyId,
  bountyTitle: bountyId === 'couch' ? 'Move a couch' : 'Rake leaves',
  name,
  avatar: null,
});
const applied = (...items: AlertItem[]): ApplicationAlert => ({ kind: 'applications', items });
const pending = (id: string, over: Partial<PendingApplication> = {}): PendingApplication => ({
  id,
  bountyId: 'couch',
  bountyTitle: 'Move a couch',
  hunterId: `h-${id}`,
  createdAt: '2026-12-15T00:00:00Z',
  answered: false,
  ...over,
});

describe('what the banner says', () => {
  it('one person: who, which bounty, and a link straight to them', () => {
    expect(alertContent(applied(item('r1', 'Jordan')))).toMatchObject({
      title: 'New application',
      body: 'Jordan is interested in your bounty.',
      detail: 'Move a couch',
      action: 'Review',
      path: '/postings/couch?person=r1',
    });
  });

  it('never shows a blank where the name should be', () => {
    expect(alertContent(applied(item('r1', null))).body).toBe('Someone is interested in your bounty.');
  });

  it('two and more people on one bounty', () => {
    expect(alertContent(applied(item('r2', 'Sam'), item('r1', 'Jordan')))).toMatchObject({
      title: '2 new applications',
      body: 'Sam and Jordan are interested in your bounty.',
      path: '/postings/couch?person=r2',
    });
    expect(alertContent(applied(item('r2', 'Sam'), item('r1', null))).body).toBe(
      'Sam and 1 other are interested in your bounty.'
    );
    expect(alertContent(applied(item('a', 'Ann'), item('b'), item('c'), item('d'))).body).toBe(
      'Ann and 3 others are interested in your bounty.'
    );
  });

  it('people on different bounties go to the list, not to one of them', () => {
    const content = alertContent(applied(item('r2', 'Sam', 'leaves'), item('r1', 'Jordan')));
    expect(content).toMatchObject({ body: 'On 2 of your bounties.', detail: null, person: null });
    expect(content.path).toContain('tab=messages&initialTab=requests');
  });

  it('being chosen opens the job', () => {
    expect(alertContent({ kind: 'chosen', items: [item('r1', 'Rob')] })).toMatchObject({
      title: 'You got the job',
      body: 'Rob chose you.',
      path: '/in-progress/couch/hunter',
    });
  });
});

describe('the waiting alerts', () => {
  it('applications close together share one banner, newest first', () => {
    const queue = enqueueAlert(enqueueAlert([], applied(item('r1'))), applied(item('r2')));
    expect(queue).toHaveLength(1);
    expect(queue[0].items.map(i => i.id)).toEqual(['r2', 'r1']);
  });

  it('the same application twice changes nothing', () => {
    const queue = enqueueAlert([], applied(item('r1')));
    expect(enqueueAlert(queue, applied(item('r1')))).toBe(queue);
  });

  it('being chosen waits its turn instead of replacing an application', () => {
    const queue = enqueueAlert([applied(item('r1'))], { kind: 'chosen', items: [item('mine')] });
    expect(queue.map(a => a.kind)).toEqual(['applications', 'chosen']);
  });

  it('drops someone withdrawn or already looked at, and keeps the rest', () => {
    const queue: ApplicationAlert[] = [
      applied(item('r2'), item('r1')),
      { kind: 'chosen', items: [item('mine')] },
    ];
    expect(pruneAlerts(queue, new Set(['r2', 'r1']))).toBe(queue);
    expect(pruneAlerts(queue, new Set(['r1']))[0].items.map(i => i.id)).toEqual(['r1']);
    expect(pruneAlerts(queue, new Set()).map(a => a.kind)).toEqual(['chosen']);
  });
});

it('counts people who are new: not seen, and not already answered', () => {
  const all = [pending('r1'), pending('r2'), pending('r3', { answered: true }), pending('r4', { bountyId: 'leaves' })];
  const fresh = newApplications(all, new Set(['r1']));
  expect(fresh.map(a => a.id)).toEqual(['r2', 'r4']);
  expect(Object.fromEntries(countByBounty(all))).toEqual({ couch: 3, leaves: 1 });
});

describe('what this device remembers', () => {
  beforeEach(() => {
    mockStored.clear();
    clearAlertState();
  });

  it('survives a restart', async () => {
    expect((await loadAlertState('me')).firstRun).toBe(true);
    markAnnounced(['r1']);
    markApplicationSeen('r1');
    clearAlertState();
    const again = await loadAlertState('me');
    expect(again.firstRun).toBe(false);
    expect([...again.announced]).toEqual(['r1']);
    expect([...again.seen]).toEqual(['r1']);
  });

  it('is kept per account', async () => {
    await loadAlertState('me');
    markApplicationSeen('r1');
    clearAlertState();
    expect((await loadAlertState('someone-else')).seen.size).toBe(0);
  });

  it('keeps what was reported before it loaded, e.g. the push tap that opened the app', async () => {
    markAnnounced(['from-push']);
    markApplicationSeen('r9');
    const state = await loadAlertState('me');
    expect(state.announced.has('from-push')).toBe(true);
    expect(state.seen.has('r9')).toBe(true);
  });

  it('tells listeners once per application', async () => {
    await loadAlertState('me');
    const heard = jest.fn();
    const stop = subscribeToSeenApplications(heard);
    markApplicationSeen('r1');
    markApplicationSeen('r1');
    stop();
    markApplicationSeen('r2');
    expect(heard).toHaveBeenCalledTimes(1);
    expect(getSeenApplications().has('r2')).toBe(true);
  });

  it('treats unreadable storage as a first run', async () => {
    mockStored.set('BE:applicationAlerts:me', '{not json');
    expect((await loadAlertState('me')).firstRun).toBe(true);
  });
});

it('holds back the system banner only for what the in-app banner will say', () => {
  setApplicationBannerReady(false);
  expect(inAppBannerCovers({ type: 'application' })).toBe(false);
  setApplicationBannerReady(true);
  expect(inAppBannerCovers({ type: 'application' })).toBe(true);
  expect(inAppBannerCovers({ type: 'acceptance' })).toBe(true);
  expect(inAppBannerCovers({ type: 'message' })).toBe(false);
  expect(inAppBannerCovers(undefined)).toBe(false);
  setApplicationBannerReady(false);
});
