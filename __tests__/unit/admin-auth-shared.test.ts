/**
 * Shared admin authorization for edge functions
 * (supabase/functions/_shared/admin-auth.ts) and constant-time secret
 * comparison (supabase/functions/_shared/secret-compare.ts).
 *
 * SEC-04 / SEC-05 / SEC-11. evaluateAdmin() must agree with the SQL function
 * public.is_admin() clause for clause; the table below is the contract, and the
 * staging script scripts/verify-admin-revocation-mfa-staging.js checks the same
 * rows against the live database.
 */
import {
  bearerMatchesSecret,
  bearerToken,
  secretMatches,
  timingSafeEqual,
} from '../../supabase/functions/_shared/secret-compare';
import {
  decodeJwtClaims,
  evaluateAdmin,
  readRequireAal2,
  requireAdmin,
  type AdminAuthClient,
} from '../../supabase/functions/_shared/admin-auth';

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
function token(claims: Record<string, unknown>): string {
  return `${b64url({ alg: 'ES256', typ: 'JWT' })}.${b64url(claims)}.sig`;
}

describe('timingSafeEqual / secretMatches / bearer helpers', () => {
  it('matches equal strings and rejects every kind of mismatch', () => {
    expect(timingSafeEqual('abc', 'abc')).toBe(true);
    expect(timingSafeEqual('abc', 'abd')).toBe(false);
    expect(timingSafeEqual('abc', 'abcd')).toBe(false);
    expect(timingSafeEqual('abcd', 'abc')).toBe(false);
    expect(timingSafeEqual('', '')).toBe(true);
    expect(timingSafeEqual('', 'x')).toBe(false);
  });

  it('is never equal for non-strings, and handles multi-byte text', () => {
    expect(timingSafeEqual(undefined, 'a')).toBe(false);
    expect(timingSafeEqual('a', null)).toBe(false);
    expect(timingSafeEqual(1 as unknown as string, 1 as unknown as string)).toBe(false);
    expect(timingSafeEqual('pässword', 'pässword')).toBe(true);
    expect(timingSafeEqual('pässword', 'passwörd')).toBe(false);
  });

  it('an unset or empty secret never matches, not even an empty guess', () => {
    expect(secretMatches('', '')).toBe(false);
    expect(secretMatches('', undefined)).toBe(false);
    expect(secretMatches('anything', null)).toBe(false);
    expect(secretMatches('s3cret', 's3cret')).toBe(true);
    expect(secretMatches('s3cret', 's3creT')).toBe(false);
    expect(secretMatches(undefined, 's3cret')).toBe(false);
  });

  it('reads the Bearer token and matches the full header', () => {
    expect(bearerToken('Bearer abc')).toBe('abc');
    expect(bearerToken('bearer abc')).toBe('');
    expect(bearerToken(null)).toBe('');
    expect(bearerToken(undefined)).toBe('');
    expect(bearerMatchesSecret('Bearer abc', 'abc')).toBe(true);
    expect(bearerMatchesSecret('Bearer abd', 'abc')).toBe(false);
    expect(bearerMatchesSecret('abc', 'abc')).toBe(false);
    expect(bearerMatchesSecret(null, 'abc')).toBe(false);
    expect(bearerMatchesSecret('Bearer ', '')).toBe(false);
    expect(bearerMatchesSecret('Bearer ', undefined)).toBe(false);
  });
});

describe('decodeJwtClaims', () => {
  it('decodes a base64url payload, including multi-byte characters', () => {
    expect(decodeJwtClaims(token({ sub: 'u1', aal: 'aal2', n: 'é' }))).toEqual({ sub: 'u1', aal: 'aal2', n: 'é' });
  });
  it('returns null for anything that is not a JWT', () => {
    expect(decodeJwtClaims('not-a-jwt')).toBeNull();
    expect(decodeJwtClaims('a.b')).toBeNull();
    expect(decodeJwtClaims('a.!!!.c')).toBeNull();
    expect(decodeJwtClaims(`${b64url({})}.${Buffer.from('"str"').toString('base64url')}.c`)).toBeNull();
  });
});

describe('evaluateAdmin mirrors public.is_admin()', () => {
  const admin = { app_metadata: { role: 'admin' }, aal: 'aal1' };
  const NOW = Date.parse('2026-12-08T12:00:00Z');
  const base = { jwtClaims: admin, liveAppMetadata: { role: 'admin' }, requireAal2: false, now: NOW };

  // [name, facts, expected]. Every row has a counterpart in the staging script.
  const cases: [string, Parameters<typeof evaluateAdmin>[0], ReturnType<typeof evaluateAdmin>][] = [
    ['claim admin + live admin', base, 'ok'],
    ['no claim', { ...base, jwtClaims: { app_metadata: {}, aal: 'aal1' } }, 'not_admin'],
    ['null claims', { ...base, jwtClaims: null }, 'not_admin'],
    ['claim says admin, live role revoked (SEC-04)', { ...base, liveAppMetadata: { provider: 'email' } }, 'not_admin'],
    ['live admin, stale token without the claim', { ...base, jwtClaims: { app_metadata: {} } }, 'not_admin'],
    ['live metadata missing', { ...base, liveAppMetadata: null }, 'not_admin'],
    ['roles array is NOT admin (SEC-11)', { ...base, jwtClaims: { app_metadata: { roles: ['admin'] } }, liveAppMetadata: { roles: ['admin'] } }, 'not_admin'],
    ['roles string is NOT admin (SEC-11)', { ...base, jwtClaims: { app_metadata: { roles: 'admin' } }, liveAppMetadata: { roles: 'admin' } }, 'not_admin'],
    ['role is another value', { ...base, jwtClaims: { app_metadata: { role: 'moderator' } }, liveAppMetadata: { role: 'moderator' } }, 'not_admin'],
    ['role is not a string', { ...base, jwtClaims: { app_metadata: { role: true } } }, 'not_admin'],
    ['soft-deleted user', { ...base, deletedAt: '2026-12-01T00:00:00Z' }, 'not_admin'],
    ['banned until the future', { ...base, bannedUntil: '2026-12-09T00:00:00Z' }, 'not_admin'],
    ['ban expired', { ...base, bannedUntil: '2026-12-07T00:00:00Z' }, 'ok'],
    ['flag OFF, aal1', base, 'ok'],
    ['flag ON, aal1', { ...base, requireAal2: true }, 'mfa_required'],
    ['flag ON, aal missing', { ...base, requireAal2: true, jwtClaims: { app_metadata: { role: 'admin' } } }, 'mfa_required'],
    ['flag ON, aal2', { ...base, requireAal2: true, jwtClaims: { ...admin, aal: 'aal2' } }, 'ok'],
    ['flag ON, aal2 but not admin', { ...base, requireAal2: true, jwtClaims: { app_metadata: {}, aal: 'aal2' } }, 'not_admin'],
    ['flag ON, aal2 but revoked live', { ...base, requireAal2: true, jwtClaims: { ...admin, aal: 'aal2' }, liveAppMetadata: {} }, 'not_admin'],
    ['flag ON, aal1 and revoked: not_admin wins (no MFA hint to a non-admin)', { ...base, requireAal2: true, liveAppMetadata: {} }, 'not_admin'],
  ];

  it.each(cases)('%s', (_name, facts, expected) => {
    expect(evaluateAdmin(facts)).toBe(expected);
  });
});

describe('requireAdmin', () => {
  type Opts = {
    liveMeta?: Record<string, unknown>;
    banned?: string | null;
    deleted?: string | null;
    getUserError?: unknown;
    flag?: boolean | 'missing-row' | { code: string };
  };
  function client(o: Opts = {}): AdminAuthClient {
    const flag = o.flag ?? false;
    return {
      auth: {
        getUser: async () => ({
          data: o.getUserError
            ? { user: null }
            : { user: { id: 'u1', app_metadata: o.liveMeta ?? { role: 'admin' }, banned_until: o.banned ?? null, deleted_at: o.deleted ?? null } },
          error: o.getUserError ?? null,
        }),
      },
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              if (typeof flag === 'object') return { data: null, error: flag };
              if (flag === 'missing-row') return { data: null, error: null };
              return { data: { require_aal2: flag }, error: null };
            },
          }),
        }),
      }),
    };
  }
  const adminTok = (extra: Record<string, unknown> = {}) => `Bearer ${token({ sub: 'u1', aal: 'aal1', app_metadata: { role: 'admin' }, ...extra })}`;

  it('rejects a missing or non-Bearer header with the existing 401 message', async () => {
    for (const h of [undefined, null, '', 'Basic abc', 'bearer abc']) {
      const r = await requireAdmin(client(), h as string);
      expect(r).toMatchObject({ ok: false, status: 401, body: { error: 'Missing or invalid authorization header' } });
    }
  });

  it('rejects a token GoTrue does not accept, or one that is not a JWT', async () => {
    expect(await requireAdmin(client({ getUserError: { message: 'bad' } }), adminTok())).toMatchObject({ ok: false, status: 401, body: { error: 'Invalid or expired token' } });
    expect(await requireAdmin(client(), 'Bearer not-a-jwt')).toMatchObject({ ok: false, status: 401 });
  });

  it('lets a live admin through and returns the user and claims', async () => {
    const r = await requireAdmin(client(), adminTok());
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.user.id).toBe('u1');
      expect(r.claims.aal).toBe('aal1');
    }
  });

  it('SEC-04: a revoked admin with a still-valid token is refused', async () => {
    const r = await requireAdmin(client({ liveMeta: { provider: 'email' } }), adminTok());
    expect(r).toMatchObject({ ok: false, status: 403, body: { error: 'Forbidden: admin access required' } });
  });

  it('SEC-11: an app_metadata.roles array no longer makes anyone an admin', async () => {
    const t = `Bearer ${token({ sub: 'u1', aal: 'aal1', app_metadata: { roles: ['admin'] } })}`;
    const r = await requireAdmin(client({ liveMeta: { roles: ['admin'] } }), t);
    expect(r).toMatchObject({ ok: false, status: 403 });
  });

  it('refuses banned and deleted admins immediately', async () => {
    const future = new Date(Date.now() + 3600_000).toISOString();
    expect(await requireAdmin(client({ banned: future }), adminTok())).toMatchObject({ ok: false, status: 403 });
    expect(await requireAdmin(client({ deleted: '2026-12-01T00:00:00Z' }), adminTok())).toMatchObject({ ok: false, status: 403 });
    const past = new Date(Date.now() - 3600_000).toISOString();
    expect((await requireAdmin(client({ banned: past }), adminTok())).ok).toBe(true);
  });

  it('SEC-05: with the flag ON, aal1 gets mfa_required and aal2 gets in', async () => {
    const r1 = await requireAdmin(client({ flag: true }), adminTok());
    expect(r1).toMatchObject({ ok: false, status: 403, body: { code: 'mfa_required' } });
    const r2 = await requireAdmin(client({ flag: true }), adminTok({ aal: 'aal2' }));
    expect(r2.ok).toBe(true);
  });

  it('with the flag ON, a non-admin still gets the plain 403 (no MFA hint)', async () => {
    const t = `Bearer ${token({ sub: 'u1', aal: 'aal2', app_metadata: {} })}`;
    const r = await requireAdmin(client({ flag: true, liveMeta: {} }), t);
    expect(r).toMatchObject({ ok: false, status: 403, body: { error: 'Forbidden: admin access required' } });
    if (!r.ok) expect(r.body.code).toBeUndefined();
  });

  it('fails CLOSED when the flag cannot be read, and says so', async () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
    const r = await requireAdmin(client({ flag: { code: '57P01' } }), adminTok());
    expect(r).toMatchObject({ ok: false, status: 503, body: { code: 'admin_settings_unavailable' } });
    spy.mockRestore();
  });

  it('treats a not-yet-migrated database (no table) and an absent row as flag OFF', async () => {
    expect((await requireAdmin(client({ flag: { code: '42P01' } }), adminTok())).ok).toBe(true);
    expect((await requireAdmin(client({ flag: { code: 'PGRST205' } }), adminTok())).ok).toBe(true);
    expect((await requireAdmin(client({ flag: 'missing-row' }), adminTok())).ok).toBe(true);
  });

  it('readRequireAal2 returns the stored value', async () => {
    expect(await readRequireAal2(client({ flag: true }))).toBe(true);
    expect(await readRequireAal2(client({ flag: false }))).toBe(false);
  });
});
