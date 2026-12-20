/** The job someone came for survives sign-up, an email in another app and a restart (#1165). */
const mockStore = new Map<string, string>();
jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (k: string) => mockStore.get(k) ?? null),
    setItem: jest.fn(async (k: string, v: string) => void mockStore.set(k, v)),
    removeItem: jest.fn(async (k: string) => void mockStore.delete(k)),
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  clearPendingJobLink,
  PENDING_JOB_LINK_TTL_MS,
  readPendingJobLink,
  rememberPendingJobLink,
} from '../../../lib/storage/pending-job-link';

const JOB = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

beforeEach(() => mockStore.clear());
afterEach(() => jest.useRealTimers());

describe('pending job link', () => {
  it('remembers one job, the last opened', async () => {
    await rememberPendingJobLink(OTHER);
    await rememberPendingJobLink(JOB);
    expect(await readPendingJobLink()).toBe(JOB);
    await clearPendingJobLink();
    expect(await readPendingJobLink()).toBeNull();
  });

  it('still works the next day, and lets go after three', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-15T12:00:00Z') });
    await rememberPendingJobLink(JOB);
    jest.setSystemTime(new Date('2026-12-16T20:00:00Z'));
    expect(await readPendingJobLink()).toBe(JOB);
    jest.setSystemTime(Date.parse('2026-12-15T12:00:00Z') + PENDING_JOB_LINK_TTL_MS + 1);
    expect(await readPendingJobLink()).toBeNull();
    expect(mockStore.size).toBe(0);
  });

  it('only ever holds a job id, so it can’t be used to send someone elsewhere', async () => {
    for (const bad of ['../admin', 'https://evil.example', '', 'job-1']) await rememberPendingJobLink(bad);
    expect(mockStore.size).toBe(0);
    mockStore.set('@bounty_pending_job_link', JSON.stringify({ bountyId: '/tabs/wallet', at: Date.now() }));
    expect(await readPendingJobLink()).toBeNull();
    mockStore.set('@bounty_pending_job_link', 'not json');
    expect(await readPendingJobLink()).toBeNull();
  });

  it('never throws when storage does', async () => {
    (AsyncStorage.setItem as jest.Mock).mockRejectedValueOnce(new Error('full'));
    await expect(rememberPendingJobLink(JOB)).resolves.toBeUndefined();
    (AsyncStorage.getItem as jest.Mock).mockRejectedValueOnce(new Error('broken'));
    await expect(readPendingJobLink()).resolves.toBeNull();
  });
});
