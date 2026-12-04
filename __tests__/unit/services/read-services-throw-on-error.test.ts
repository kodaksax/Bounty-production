/**
 * Read services: "couldn't load" must be distinguishable from "nothing there".
 * Each read keeps its old resolve-on-error default for callers that never
 * opted in, and rethrows with `throwOnError` (HUN-01, HUN-03, HUN-08).
 */
jest.mock('@react-native-community/netinfo', () => ({ fetch: jest.fn() }));
jest.mock('../../../lib/supabase', () => ({
  supabase: { from: jest.fn(), rpc: jest.fn() },
  isSupabaseConfigured: true,
}));
jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { error: jest.fn(), warning: jest.fn(), info: jest.fn() },
}));
jest.mock('../../../lib/utils/network', () => ({
  getReachableApiBaseUrl: jest.fn(() => 'http://localhost:3001'),
}));
jest.mock('../../../lib/services/offline-queue-service', () => ({
  offlineQueueService: { enqueue: jest.fn() },
}));
jest.mock('../../../lib/services/websocket-adapter', () => ({
  wsAdapter: { isConnected: jest.fn(), send: jest.fn() },
}));

const { bountyService } = require('../../../lib/services/bounty-service');
const { searchBountiesNearby } = require('../../../lib/services/bounty-location-service');
const { userSearchService } = require('../../../lib/services/user-search-service');
const { supabase } = require('../../../lib/supabase');

/** What supabase-js resolves when the fetch itself failed. */
const DROPPED = {
  message: 'TypeError: Network request failed',
  details: 'TypeError: Network request failed',
  hint: '',
  code: '',
};

/** A chainable query whose await resolves `result`. */
function query(result: { data: unknown; error: unknown; count?: number }) {
  const chain: any = {};
  for (const m of ['select', 'eq', 'in', 'or', 'ilike', 'gte', 'lte', 'order', 'range']) {
    chain[m] = jest.fn(() => chain);
  }
  chain.maybeSingle = jest.fn(() => Promise.resolve(result));
  chain.then = (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

beforeEach(() => {
  jest.clearAllMocks();
  supabase.from.mockReset();
  supabase.rpc.mockReset();
});

describe('bountyService.getById', () => {
  it('a missing row is null with or without throwOnError', async () => {
    supabase.from.mockImplementation(() => query({ data: null, error: null }));
    await expect(bountyService.getById('b1')).resolves.toBeNull();
    await expect(bountyService.getById('b1', { throwOnError: true })).resolves.toBeNull();
  });

  it('a failed read rethrows the PostgREST error with throwOnError', async () => {
    supabase.from.mockImplementation(() => query({ data: null, error: DROPPED }));
    await expect(bountyService.getById('b1', { throwOnError: true })).rejects.toBe(DROPPED);
  });

  it('keeps the old null-on-error default for callers that did not opt in', async () => {
    supabase.from.mockImplementation(() => query({ data: null, error: DROPPED }));
    await expect(bountyService.getById('b1')).resolves.toBeNull();
  });
});

describe('bountyService.searchWithFilters', () => {
  it('rethrows a failed search with throwOnError, and resolves [] without it', async () => {
    supabase.from.mockImplementation(() => query({ data: null, error: DROPPED }));
    await expect(bountyService.searchWithFilters({ keywords: 'mow' }, { throwOnError: true })).rejects.toThrow(
      /Network request failed/
    );
    await expect(bountyService.searchWithFilters({ keywords: 'mow' })).resolves.toEqual([]);
  });

  it('an empty result is still [] with throwOnError', async () => {
    supabase.from.mockImplementation(() => query({ data: [], error: null }));
    await expect(bountyService.searchWithFilters({ keywords: 'mow' }, { throwOnError: true })).resolves.toEqual([]);
  });
});

describe('searchBountiesNearby', () => {
  it('rethrows a failed rpc with throwOnError, and resolves [] without it', async () => {
    supabase.rpc.mockResolvedValue({ data: null, error: DROPPED });
    await expect(searchBountiesNearby({ radiusMiles: 25, throwOnError: true })).rejects.toBe(DROPPED);
    await expect(searchBountiesNearby({ radiusMiles: 25 })).resolves.toEqual([]);
  });

  it('does not send throwOnError to the server', async () => {
    supabase.rpc.mockResolvedValue({ data: [], error: null });
    await searchBountiesNearby({ radiusMiles: 25, throwOnError: true });
    expect(supabase.rpc.mock.calls[0][1]).not.toHaveProperty('throwOnError');
  });
});

describe('userSearchService.searchUsers', () => {
  it('rethrows a failed search with throwOnError, and resolves an empty page without it', async () => {
    supabase.from.mockImplementation(() => query({ data: null, error: DROPPED }));
    await expect(userSearchService.searchUsers({ keywords: 'lee' }, { throwOnError: true })).rejects.toThrow(
      /Network request failed/
    );
    await expect(userSearchService.searchUsers({ keywords: 'lee' })).resolves.toMatchObject({ results: [], total: 0 });
  });
});
