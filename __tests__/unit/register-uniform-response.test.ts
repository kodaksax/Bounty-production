/**
 * #1177: with REGISTER_UNIFORM_RESPONSE_ENABLED on, /auth/register answers the
 * same for an email that has an account as for a new one. Off (the default), it
 * answers as installed app builds expect. Runs the real handler.
 */
const createUser = jest.fn();
let existingEmail: { id: string } | null = null;
let takenUsername: { id: string } | null = null;

const from = () => {
  let byUsername = false;
  const query: any = {
    select: () => query,
    eq: () => query,
    ilike: () => { byUsername = true; return query; },
    limit: () => query,
    maybeSingle: async () => ({ data: byUsername ? takenUsername : existingEmail, error: null }),
    upsert: async () => ({ error: null }),
  };
  return query;
};

jest.mock(
  'https://esm.sh/@supabase/supabase-js@2',
  () => ({ createClient: () => ({ from, auth: { admin: { createUser: (...a: unknown[]) => createUser(...a) } } }) }),
  { virtual: true }
);
jest.mock('../../supabase/functions/_shared/register-throttle', () => ({
  registerThrottledBy: jest.fn().mockResolvedValue(null),
}));

function register(uniform: boolean) {
  let handler!: (req: any) => Promise<Response>;
  const env: Record<string, string | undefined> = {
    SUPABASE_URL: 'https://x.test',
    SUPABASE_SERVICE_ROLE_KEY: 'key',
    REGISTER_UNIFORM_RESPONSE_ENABLED: uniform ? 'true' : undefined,
  };
  (global as any).Deno = { env: { get: (k: string) => env[k] }, serve: (h: typeof handler) => { handler = h; } };
  jest.isolateModules(() => { require('../../supabase/functions/auth/index'); });
  return async () => {
    const res = await handler({
      method: 'POST',
      url: 'https://x.test/functions/v1/auth/register',
      headers: { get: () => null },
      json: async () => ({ email: 'Someone@Example.com', password: 'CorrectHorse1!', username: 'tester' }),
    });
    return { status: res.status, body: JSON.parse(await res.text()) };
  };
}

const realResponse = global.Response;
beforeEach(() => {
  existingEmail = null;
  takenUsername = null;
  createUser.mockReset().mockResolvedValue({ data: { user: { id: 'new-id' } }, error: null });
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  (global as any).Response = class {
    status: number;
    constructor(private text_: string, init: { status: number }) { this.status = init.status; }
    async text() { return this.text_; }
  };
});
afterEach(() => {
  jest.restoreAllMocks();
  global.Response = realResponse;
  delete (global as any).Deno;
});

const emailExists = {
  data: { user: null },
  error: { message: 'A user with this email address has already been registered', status: 422, code: 'email_exists' },
};

it('on: a new email, a known one and one only auth knows get the same answer', async () => {
  const post = register(true);
  const fresh = await post();
  expect(fresh).toEqual({ status: 201, body: { success: true, email: 'someone@example.com' } });
  expect(createUser).toHaveBeenCalledTimes(1);

  existingEmail = { id: 'old-id' };
  expect(await post()).toEqual(fresh);
  // Nothing is created or changed for the account that was already there.
  expect(createUser).toHaveBeenCalledTimes(1);

  existingEmail = null;
  createUser.mockResolvedValueOnce(emailExists);
  expect(await post()).toEqual(fresh);
});

it('on: a taken username answers the same for both kinds of email', async () => {
  const post = register(true);
  takenUsername = { id: 'other' };
  const fresh = await post();
  existingEmail = { id: 'old-id' };
  expect(await post()).toEqual(fresh);
  expect(fresh.status).toBe(409);
});

it('off: a known email still answers 409, also when only auth knows it', async () => {
  const post = register(false);
  const conflict = { status: 409, body: { error: 'Email already registered' } };
  createUser.mockResolvedValueOnce(emailExists);
  expect(await post()).toEqual(conflict);
  existingEmail = { id: 'old-id' };
  takenUsername = { id: 'old-id' };
  expect(await post()).toEqual(conflict);
});
