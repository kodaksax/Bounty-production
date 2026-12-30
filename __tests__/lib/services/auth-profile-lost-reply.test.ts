/**
 * #1365: on 2026-12-30 a new user's profile write reached the database (the
 * API logged 200) but the phone lost the answer. updateProfile then tried an
 * upsert without a username, which Postgres always refuses (23502), so a saved
 * profile was reported as not saved and the real reason was hidden.
 *
 * @jest-environment node
 */
jest.mock('../../../lib/services/analytics-service', () => ({
  analyticsService: { trackEvent: jest.fn(), updateUserProperties: jest.fn() },
}));
jest.mock('../../../lib/supabase', () => ({
  supabase: { from: jest.fn(), rpc: jest.fn(), auth: { getSession: jest.fn() } },
  isSupabaseConfigured: true,
}));
jest.mock('../../../lib/utils/error-logger', () => ({
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
}));

import { authProfileService } from '../../../lib/services/auth-profile-service';

const { supabase } = require('../../../lib/supabase');
const USER_ID = 'user-1';
// What supabase-js resolves with when fetch rejects.
const LOST = { message: 'TypeError: Network request failed', details: '', hint: '', code: '' };
const NO_ROW = { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' };
const NOT_NULL = { code: '23502', message: 'null value in column "username" violates not-null constraint' };
const ok = { data: { id: USER_ID }, error: null };
const fail = (error: unknown) => ({ data: null, error });

let row: Record<string, unknown>;
const update = jest.fn();
const upsert = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  update.mockReset();
  upsert.mockReset().mockResolvedValue(fail(NOT_NULL));
  row = { id: USER_ID, username: 'maya', onboarding_completed: false };
  supabase.from.mockImplementation(() => ({
    update: (u: object) => ({ eq: () => ({ select: () => ({ single: () => update(u) }) }) }),
    upsert: (u: object) => ({ select: () => ({ single: () => upsert(u) }) }),
  }));
  supabase.rpc.mockReset().mockImplementation(async () => ({ data: { ...row }, error: null }));
  const service = authProfileService as any;
  service.currentSession = { user: { id: USER_ID } };
  service.currentProfile = { id: USER_ID, username: 'maya' };
  service.takeLastUpdateError();
});

afterEach(() => jest.restoreAllMocks());

it('sends the save again when the answer to the first one was lost', async () => {
  update
    .mockImplementationOnce(async (u: object) => {
      Object.assign(row, u); // the server saved it
      return fail(LOST);
    })
    .mockResolvedValueOnce(ok);

  const saved = await authProfileService.updateProfile({ onboarding_completed: true });

  expect(saved?.onboarding_completed).toBe(true);
  expect(update).toHaveBeenCalledTimes(2);
  expect(upsert).not.toHaveBeenCalled();
});

it('gives up after one resend and keeps the connection failure as the reason', async () => {
  update.mockResolvedValue(fail(LOST));

  await expect(authProfileService.updateProfile({ onboarding_completed: true })).resolves.toBeNull();

  expect(update).toHaveBeenCalledTimes(2);
  expect(upsert).not.toHaveBeenCalled();
  expect(authProfileService.takeLastUpdateError()).toBe(LOST);
});

it('does not resend or upsert after an answer from the database', async () => {
  const taken = { code: '23505', message: 'duplicate key value: profiles_username_key' };
  update.mockResolvedValue(fail(taken));

  await expect(authProfileService.updateProfile({ username: 'taken' })).resolves.toBeNull();

  expect(update).toHaveBeenCalledTimes(1);
  expect(upsert).not.toHaveBeenCalled();
  expect(authProfileService.takeLastUpdateError()).toBe(taken);
});

it('creates a missing profile only when the update carries a username', async () => {
  update.mockResolvedValue(fail(NO_ROW));

  await expect(authProfileService.updateProfile({ about: 'hi' })).resolves.toBeNull();
  expect(upsert).not.toHaveBeenCalled();
  expect(authProfileService.takeLastUpdateError()).toBe(NO_ROW);

  upsert.mockResolvedValue(ok);
  await expect(authProfileService.updateProfile({ username: 'maya' })).resolves.not.toBeNull();
  expect(upsert).toHaveBeenCalledWith({ id: USER_ID, username: 'maya' });
});

it('reads the saved profile again when that answer was lost', async () => {
  update.mockResolvedValue(ok);
  supabase.rpc.mockResolvedValueOnce(fail(LOST));

  await expect(authProfileService.updateProfile({ about: 'hi' })).resolves.not.toBeNull();
  expect(supabase.rpc).toHaveBeenCalledTimes(2);
});

it('refreshProfile({ skipCache }) answers from the server, not the cached copy', async () => {
  jest
    .spyOn(authProfileService as any, 'loadFromCache')
    .mockResolvedValue({ id: USER_ID, username: 'maya', onboarding_completed: false });
  row.onboarding_completed = true;

  expect((await authProfileService.refreshProfile())?.onboarding_completed).toBe(false);
  expect((await authProfileService.refreshProfile({ skipCache: true }))?.onboarding_completed).toBe(true);
});
