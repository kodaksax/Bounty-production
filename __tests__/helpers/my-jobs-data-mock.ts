/**
 * A stand-in for hooks/useMyJobsData in BountyFeed tests. The feed reads it
 * for Home's "Your jobs"; tests that aren't about that section get an
 * account with no jobs, loaded.
 *
 *   jest.mock('../../hooks/useMyJobsData', () => require('../helpers/my-jobs-data-mock').hookModule);
 *
 * Tests that are about the section set `myJobsDataMock.current`.
 */
import type { MyJobsData } from '../../hooks/useMyJobsData';

export function emptyMyJobsData(over: Partial<MyJobsData> = {}): MyJobsData {
  return {
    jobs: [],
    offers: [],
    applicantsByBounty: new Map(),
    myBounties: [],
    setMyBounties: jest.fn(),
    loading: false,
    refreshing: false,
    error: null,
    setError: jest.fn(),
    refresh: jest.fn(async () => {}),
    reloadPosted: jest.fn(async () => {}),
    reloadOffers: jest.fn(async () => {}),
    hideForHunter: jest.fn(async () => {}),
    markHiddenLocally: jest.fn(),
    totalUnreadMessages: 0,
    ...over,
  };
}

/** Set per test; must stay the same object across renders (the feed keys effects on its callbacks). */
export const myJobsDataMock: { current: MyJobsData | null } = { current: null };

let fallback: MyJobsData | null = null;
export const hookModule = {
  useMyJobsData: () => myJobsDataMock.current ?? (fallback ??= emptyMyJobsData()),
};
