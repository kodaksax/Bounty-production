/**
 * Connected apps can't move money.
 *
 * A token that Supabase Auth's OAuth 2.1 server issues to an app (an AI
 * assistant a person signed in to Bounty) carries a client_id claim. Those
 * tokens are refused by every edge function that can charge, hold, release,
 * refund or pay out, by admin tools, and by the Data API for anything but
 * reads and declining an applicant:
 *   supabase/functions/_shared/connected-app.ts
 *   supabase/migrations/20270102100000_connected_app_tokens_read_only.sql
 *
 * The pre-request SQL was also run against Postgres 16 (see the PR): ordinary
 * tokens pass, app tokens may GET and PATCH /bounty_requests, and are refused
 * on RPC calls and other writes.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  CONNECTED_APP_ERROR_CODE,
  connectedAppClientId,
  refuseConnectedApp,
} from '../../supabase/functions/_shared/connected-app';
import { requireAdmin, type AdminAuthClient } from '../../supabase/functions/_shared/admin-auth';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwt = (claims: Record<string, unknown>) => `${b64url({ alg: 'ES256', typ: 'JWT' })}.${b64url(claims)}.sig`;
const APP = `Bearer ${jwt({ sub: 'u1', role: 'authenticated', client_id: 'claude-app' })}`;
const PERSON = `Bearer ${jwt({ sub: 'u1', role: 'authenticated' })}`;

describe('connectedAppClientId', () => {
  it('finds the app a token was issued to', () => {
    expect(connectedAppClientId(APP)).toBe('claude-app');
    expect(connectedAppClientId(`bearer   ${jwt({ client_id: ' c2 ' })}`)).toBe('c2');
  });

  it('treats everything else as a person or a server, not an app', () => {
    expect(connectedAppClientId(PERSON)).toBeNull();
    expect(connectedAppClientId(`Bearer ${jwt({ client_id: '' })}`)).toBeNull();
    expect(connectedAppClientId(`Bearer ${jwt({ client_id: 42 })}`)).toBeNull();
    expect(connectedAppClientId('Bearer sb_publishable_abc')).toBeNull();
    expect(connectedAppClientId('Bearer a.%%%.c')).toBeNull();
    expect(connectedAppClientId('Basic abc')).toBeNull();
    expect(connectedAppClientId(null)).toBeNull();
  });
});

describe('refuseConnectedApp', () => {
  const req = (auth?: string) =>
    new Request('https://x.test/functions/v1/payments/confirm', { method: 'POST', headers: auth ? { Authorization: auth } : {} });

  it('answers an app token with 403 and a code the caller can read', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const res = refuseConnectedApp(req(APP), { 'Access-Control-Allow-Origin': '*' })!;
    expect(res.status).toBe(403);
    expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await res.json()).toMatchObject({ code: CONNECTED_APP_ERROR_CODE });
    warn.mockRestore();
  });

  it('lets people, servers and anonymous callers through', () => {
    expect(refuseConnectedApp(req(PERSON))).toBeNull();
    expect(refuseConnectedApp(req())).toBeNull();
  });
});

describe('every money function refuses app tokens before it does anything', () => {
  const MONEY = [
    'accept-bounty-request',
    'admin-withdrawals',
    'apple-pay',
    'bounty-checkout',
    'bounty-payments',
    'completion',
    'connect',
    'payments',
    'wallet',
    'web-account',
  ];
  it.each(MONEY)('%s', (fn) => {
    const src = read(`supabase/functions/${fn}/index.ts`);
    expect(src).toMatch(/import \{ refuseConnectedApp \} from '\.\.\/_shared\/connected-app\.ts'/);
    const serve = src.search(/(Deno\.serve|^serve)\(async \(req: Request\) => \{/m);
    const guard = src.indexOf('refuseConnectedApp(req', serve);
    expect(serve).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(serve);
    // Before the function looks at who the caller is.
    const auth = src.slice(serve).search(/auth\.getUser|requireAdmin\(/);
    if (auth > -1) expect(guard - serve).toBeLessThan(auth);
  });

  it('poster-web lets an app read and decline, and nothing else', () => {
    const src = read('supabase/functions/poster-web/index.ts');
    expect(src).toContain(
      "if (connectedAppClientId(authHeader) && req.method !== 'GET' && !(seg[0] === 'requests' && seg[2] === 'decline')) {"
    );
    expect(src.indexOf('connectedAppClientId(authHeader)')).toBeLessThan(src.indexOf("seg[0] === 'bounties' && seg[2] === 'confirm-completion'"));
  });
});

describe('admin tools refuse app tokens, even on an admin account', () => {
  it('answers 403 without asking Supabase Auth', async () => {
    const getUser = jest.fn();
    const client = { auth: { getUser }, from: jest.fn() } as unknown as AdminAuthClient;
    const adminApp = `Bearer ${jwt({ sub: 'a', role: 'authenticated', app_metadata: { role: 'admin' }, client_id: 'x' })}`;
    expect(await requireAdmin(client, adminApp)).toMatchObject({ ok: false, status: 403, body: { code: CONNECTED_APP_ERROR_CODE } });
    expect(getUser).not.toHaveBeenCalled();
  });
});

describe('Data API: app tokens are read-only apart from declining', () => {
  const SQL = read('supabase/migrations/20270102100000_connected_app_tokens_read_only.sql');

  it('registers the pre-request check with PostgREST', () => {
    expect(SQL).toContain("ALTER ROLE authenticator SET pgrst.db_pre_request = 'public.fn_pgrst_pre_request';");
    expect(SQL).toContain("NOTIFY pgrst, 'reload config';");
  });

  it('returns at once for ordinary tokens', () => {
    expect(SQL).toMatch(/IF public\.fn_request_client_id\(\) IS NULL THEN\s+RETURN;/);
  });

  it('allows reads and PATCH /bounty_requests only, and refuses the rest with 403', () => {
    expect(SQL).toContain("IF v_method IN ('GET', 'HEAD', 'OPTIONS') THEN");
    expect(SQL).toContain("IF v_method = 'PATCH' AND v_path = '/bounty_requests' THEN");
    expect(SQL).toContain("RAISE SQLSTATE 'PGRST' USING");
    expect(SQL).toContain("json_build_object('status', 403)");
  });

  it('documents the rollback', () => {
    expect(SQL).toContain('ALTER ROLE authenticator RESET pgrst.db_pre_request;');
  });
});
