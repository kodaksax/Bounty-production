/* scripts/verify-admin-revocation-mfa-staging.js
 *
 * STAGING-ONLY verification for SEC-04 (immediate admin revocation),
 * SEC-05 (aal2 requirement behind a flag) and SEC-11 (one admin check).
 * Refuses to run against anything but the staging project. Creates
 * disposable users (example.invalid addresses), never touches real data, and
 * never calls anything that moves money: the escrow functions are called with a
 * dispute id that does not exist, so a caller who passes the admin gate stops
 * at "Dispute ... not found" (P0002).
 *
 *   NODE_EXTRA_CA_CERTS=<supabase root ca pem> \
 *     node scripts/verify-admin-revocation-mfa-staging.js [--edge=<probe-function-name>]
 *
 * (The pooler's TLS chain needs the Supabase Root 2021 CA; see
 *  reference_staging_pg_tls_root_ca in the project notes.)
 *
 * What it needs on staging:
 *   - migrations 20261209130000 / 130100 / 130200 applied
 *   - --edge: a deployed function that calls requireAdmin() from
 *     supabase/functions/_shared/admin-auth.ts and answers its JSON body
 *   - the real TOTP step is SKIPPED while Auth > Multi-Factor has TOTP
 *     enrolment disabled on the project (it is, on staging, as of 2026-12-08)
 *
 * The aal flag is switched ON for a short window (forced, because staging's
 * real admin has no factor) and is ALWAYS switched back OFF in `finally`.
 * Exit code 1 if any check FAILs.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const { createClient } = require(path.join(ROOT, 'node_modules', '@supabase', 'supabase-js'));
const { connect } = require('./lib/ro-query.js');

const STAGING = 'gwumwpoomwvkjyibdmpj';
const PROD = 'xwlwqzzphmmhghiqvkeu';

function loadEnv() {
  const text = fs.readFileSync(path.join(ROOT, '.env.staging'), 'utf8');
  const get = (k) => (text.match(new RegExp('^\\s*' + k + '\\s*=\\s*"?([^"\\r\\n]+)"?', 'm')) || [])[1];
  const e = { url: get('SUPABASE_URL'), anon: get('SUPABASE_ANON_KEY'), service: get('SUPABASE_SERVICE_ROLE_KEY'), jwtSecret: get('SUPABASE_JWT_SECRET') };
  if (!e.url || !e.url.includes(STAGING) || e.url.includes(PROD)) throw new Error('REFUSING: .env.staging SUPABASE_URL is not the staging project');
  return e;
}
const E = loadEnv();
const admin = createClient(E.url, E.service, { auth: { autoRefreshToken: false, persistSession: false } });
const client = (token) => createClient(E.url, E.anon, { auth: { autoRefreshToken: false, persistSession: false }, global: { headers: token ? { Authorization: 'Bearer ' + token } : {} } });

const created = [];
async function mkUser(appMeta) {
  const email = `sec0405-${crypto.randomBytes(5).toString('hex')}@example.invalid`;
  const password = 'T3st-' + crypto.randomBytes(9).toString('hex');
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: appMeta || {} });
  if (error) throw new Error('createUser: ' + error.message);
  created.push(data.user.id);
  return { id: data.user.id, email, password };
}
async function login(u) {
  const c = client();
  const { data, error } = await c.auth.signInWithPassword({ email: u.email, password: u.password });
  if (error) throw new Error('login: ' + error.message);
  return { token: data.session.access_token, c, rpc: client(data.session.access_token) };
}
const claimsOf = (t) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
const sum = (e) => (e ? `${e.code || e.status || '?'} ${String(e.message).slice(0, 80)}${e.hint ? ' [hint=' + e.hint + ']' : ''}` : 'OK');

/** Re-sign claims with the legacy HS256 secret, if staging still accepts it. Only the `aal` claim is changed. */
function mint(realToken, patch) {
  if (!E.jwtSecret) return null;
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const d = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ ...claimsOf(realToken), ...patch });
  return d + '.' + crypto.createHmac('sha256', E.jwtSecret).update(d).digest('base64url');
}

function totp(secret, t = Date.now()) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secret.replace(/=+$/, '').toUpperCase().replace(/\s/g, '')) bits += A.indexOf(ch).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const ctr = Buffer.alloc(8);
  ctr.writeBigUInt64BE(BigInt(Math.floor(t / 30000)));
  const h = crypto.createHmac('sha1', key).update(ctr).digest();
  const o = h[19] & 15;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1000000).padStart(6, '0');
}

/** Run `fn(q)` as <role> with the given JWT claims, in a transaction that is always rolled back. */
async function asClaims(claims, role, fn) {
  const c = await connect('staging');
  try {
    await c.query('BEGIN');
    await c.query(`SET LOCAL ROLE ${role}`);
    await c.query("select set_config('request.jwt.claims', $1, true)", [JSON.stringify(claims)]);
    return await fn(async (sql) => {
      await c.query('SAVEPOINT s');
      try { const r = await c.query(sql); await c.query('RELEASE SAVEPOINT s'); return { ok: true, rows: r.rows }; }
      catch (e) { await c.query('ROLLBACK TO SAVEPOINT s'); return { ok: false, code: e.code, msg: e.message, hint: e.hint }; }
    });
  } finally { await c.query('ROLLBACK').catch(() => {}); await c.end(); }
}

let pass = 0, fail = 0, skip = 0;
const check = (name, cond, detail) => { cond ? pass++ : fail++; console.log((cond ? 'PASS ' : 'FAIL ') + name + (detail ? '  -> ' + detail : '')); };
const skipped = (name, why) => { skip++; console.log('SKIP ' + name + '  -> ' + why); };

const setFlag = (on, force) => admin.rpc('admin_set_require_aal2', { p_enabled: on, p_force: !!force });
const NOPE = 2147483000; // a dispute id that does not exist: passes the admin gate, then P0002

async function main() {
  const edgeName = (process.argv.find((a) => a.startsWith('--edge=')) || '').slice(7);
  const release = (c) => c.rpc('fn_release_wallet_escrow_for_dispute', { p_dispute_id: NOPE });
  const refund = (c) => c.rpc('fn_refund_wallet_escrow_for_dispute', { p_dispute_id: NOPE });
  const disputes = (c) => c.from('bounty_disputes').select('id', { count: 'exact', head: true });
  const gated = (c) => c.rpc('admin_moderation_metrics');
  const passedGate = (r) => r.error && r.error.code === 'P0002';
  const denied = (r) => r.error && r.error.code === '42501';

  console.log('== flag starts OFF');
  const st = await admin.from('admin_security_config').select('require_aal2').single();
  check('admin_security_config.require_aal2 is false', st.data && st.data.require_aal2 === false);

  console.log('\n== SEC-04: revocation is immediate (flag OFF)');
  const a = await mkUser({ role: 'admin' });
  const sa = await login(a);
  check('live admin passes the gate: release', passedGate(await release(sa.rpc)));
  check('live admin passes the gate: refund', passedGate(await refund(sa.rpc)));
  const dN = (await disputes(sa.rpc)).count;
  check('live admin reads disputes through the admin policy', dN > 0, 'count ' + dN);
  await admin.auth.admin.updateUserById(a.id, { app_metadata: { role: null } });
  check('revoked, same token: release DENIED', denied(await release(sa.rpc)));
  check('revoked, same token: refund DENIED', denied(await refund(sa.rpc)));
  check('revoked, same token: admin_* RPC DENIED', denied(await gated(sa.rpc)));
  check('revoked, same token: policy read returns 0 rows', (await disputes(sa.rpc)).count === 0);
  await admin.auth.admin.updateUserById(a.id, { app_metadata: { role: 'admin' } });
  check('re-granted, same token: allowed again', passedGate(await release(sa.rpc)));

  const b = await mkUser({ role: 'admin' });
  const sb = await login(b);
  check('admin B passes before ban', passedGate(await release(sb.rpc)));
  await admin.auth.admin.updateUserById(b.id, { ban_duration: '1h' });
  check('banned admin, same token: DENIED immediately', denied(await release(sb.rpc)));
  await admin.auth.admin.updateUserById(b.id, { ban_duration: 'none' });

  console.log('\n== negative controls: non-admin and anon');
  const p = await mkUser({});
  const sp = await login(p);
  for (const [who, c] of [['non-admin', sp.rpc], ['anon', client()]]) {
    check(`${who}: release denied`, denied(await release(c)), sum((await release(c)).error));
    check(`${who}: refund denied`, denied(await refund(c)));
  }
  check('non-admin sees 0 disputes (not a party)', (await disputes(sp.rpc)).count === 0);
  const rolesOnly = await mkUser({ roles: ['admin'] });
  const sr = await login(rolesOnly);
  check('SEC-11: roles:["admin"] without role is NOT an admin in SQL', denied(await release(sr.rpc)) && denied(await gated(sr.rpc)));

  // every authenticated admin_* RPC, as a non-admin and as anon, at SQL level
  const c0 = await connect('staging');
  const fns = (await c0.query(`select p.proname, p.proargtypes::oid[]::regtype[]::text[] argt
      from pg_proc p join pg_namespace n on n.oid=p.pronamespace
     where n.nspname='public' and p.proname like 'admin\\_%' and p.proname <> 'admin_assert_role'
       and has_function_privilege('authenticated', p.oid, 'EXECUTE') order by 1`)).rows;
  await c0.end();
  // admin_bounty_status_transition_allowed is an IMMUTABLE pure transition table (deliberately
  // granted to authenticated in 20260904020000, called by admin_set_bounty_status); no data, no gate.
  const PURE = new Set(['admin_bounty_status_transition_allowed']);
  const call = (f) => `select * from public.${f.proname}(${f.argt.map((t) => `NULL::${t}`).join(', ')})`;
  const nonAdmin = await asClaims({ sub: p.id, role: 'authenticated', aal: 'aal2', app_metadata: {} }, 'authenticated', async (q) => {
    const out = []; for (const f of fns) out.push({ f: f.proname, r: await q(call(f)) });
    out.push({ f: 'admin_assert_role', r: await q('select public.admin_assert_role()') }); return out;
  });
  const gatedNA = nonAdmin.filter((x) => !PURE.has(x.f));
  const badNA = gatedNA.filter((x) => !(x.r.ok === false && x.r.code === '42501'));
  check(`non-admin: ${gatedNA.length - badNA.length}/${gatedNA.length} gated admin_* RPCs raise 42501`, badNA.length === 0, badNA.map((x) => x.f).join(', ') || 'all 42501');
  const anonRes = await asClaims({ role: 'anon' }, 'anon', async (q) => {
    const out = []; for (const f of fns) out.push({ f: f.proname, r: await q(call(f)) }); return out;
  });
  const badAnon = anonRes.filter((x) => !(x.r.ok === false && x.r.code === '42501'));
  check(`anon: ${anonRes.length - badAnon.length}/${anonRes.length} admin_* RPCs refused (42501, no EXECUTE)`, badAnon.length === 0, badAnon.map((x) => x.f).join(', ') || 'all refused');

  console.log('\n== SEC-05: aal2 flag');
  for (const [who, c] of [['non-admin', sp.rpc], ['anon', client()]]) {
    check(`${who} cannot call admin_set_require_aal2`, denied(await c.rpc('admin_set_require_aal2', { p_enabled: true })));
    check(`${who} cannot read admin_security_config`, !!(await c.from('admin_security_config').select('*')).error);
  }
  const guard = await setFlag(true, false);
  check('lockout guard refuses to enable while an admin has no MFA factor', guard.error && guard.error.code === '55000', sum(guard.error));
  check('flag still OFF after the refusal', (await admin.from('admin_security_config').select('require_aal2').single()).data.require_aal2 === false);

  const t1 = sa.token; // a genuine aal1 token for admin A
  const t2 = mint(t1, { aal: 'aal2' });
  if (!t2) skipped('minted aal2 checks', 'no SUPABASE_JWT_SECRET in .env.staging');

  const f = await setFlag(true, true);
  check('flag forced ON for the test window', !f.error && f.data.require_aal2_after === true);
  try {
    check('ON + aal1 admin: release DENIED', denied(await release(client(t1))));
    const h = await gated(client(t1));
    check('ON + aal1 admin: admin_* RPC DENIED with hint mfa_required', denied(h) && h.error.hint === 'mfa_required', sum(h.error));
    check('ON + aal1 admin: policy read returns 0 rows', (await disputes(client(t1))).count === 0);
    const hn = await gated(sp.rpc);
    check('ON: a non-admin gets 42501 with NO mfa hint', denied(hn) && !hn.error.hint, sum(hn.error));

    if (t2) {
      const ok = client(t2);
      const accepted = !(await ok.rpc('admin_moderation_metrics')).error || !denied(await release(ok));
      if (!accepted) skipped('minted aal2 checks', 'staging no longer accepts the legacy HS256 secret');
      else {
        check('ON + aal2 admin: release passes the gate', passedGate(await release(ok)));
        check('ON + aal2 admin: admin_* RPC works', !(await gated(ok)).error);
        check('ON + aal2 admin: policy read returns rows', (await disputes(ok)).count > 0);
        check('ON + aal1 token is still DENIED alongside it', denied(await release(client(t1))));
        const tq = mint(sp.token, { aal: 'aal2' });
        check('ON + aal2 NON-admin: still DENIED', denied(await release(client(tq))));
        await admin.auth.admin.updateUserById(a.id, { app_metadata: { role: null } });
        check('ON + aal2 REVOKED admin: DENIED immediately', denied(await release(ok)));
        await admin.auth.admin.updateUserById(a.id, { app_metadata: { role: 'admin' } });
      }
    }

    // SQL-level parity rows for public.is_admin() (same table as __tests__/unit/admin-auth-shared.test.ts)
    const isAdminSql = (claims) => asClaims({ role: 'authenticated', ...claims }, 'authenticated', async (q) => (await q('select public.is_admin() v')).rows[0].v);
    const adm = { sub: a.id, app_metadata: { role: 'admin' } };
    check('parity: flag ON, aal1 -> false', (await isAdminSql({ ...adm, aal: 'aal1' })) === false);
    check('parity: flag ON, no aal claim -> false', (await isAdminSql({ ...adm })) === false);
    check('parity: flag ON, aal2 -> true', (await isAdminSql({ ...adm, aal: 'aal2' })) === true);
    check('parity: flag ON, aal2 but no admin claim -> false', (await isAdminSql({ sub: a.id, app_metadata: {}, aal: 'aal2' })) === false);
    check('parity: flag ON, aal2, claim admin, live user not admin -> false', (await isAdminSql({ sub: p.id, app_metadata: { role: 'admin' }, aal: 'aal2' })) === false);
    check('parity: roles array only -> false', (await isAdminSql({ sub: rolesOnly.id, app_metadata: { roles: ['admin'] }, aal: 'aal2' })) === false);

    if (edgeName) {
      console.log(`\n== edge probe (${edgeName}) with the flag ON`);
      const call = async (token, qs = '') => {
        const res = await fetch(`${E.url}/functions/v1/${edgeName}${qs}`, { method: 'POST', headers: token ? { Authorization: 'Bearer ' + token, apikey: E.anon } : { apikey: E.anon } });
        return { status: res.status, body: await res.json().catch(() => ({})) };
      };
      let r = await call(null); check('edge: no token -> 401', r.status === 401);
      r = await call('not.a.jwt'); check('edge: garbage token -> 401', r.status === 401);
      r = await call(sp.token); check('edge: non-admin -> 403 (no code)', r.status === 403 && !r.body.code, JSON.stringify(r.body));
      r = await call(sr.token); check('edge SEC-11: roles-array-only user -> 403', r.status === 403, JSON.stringify(r.body));
      r = await call(t1); check('edge ON: admin aal1 -> 403 mfa_required', r.status === 403 && r.body.code === 'mfa_required', JSON.stringify(r.body));
      if (t2) {
        r = await call(t2); check('edge ON: admin aal2 -> 200', r.status === 200 && r.body.ok === true, JSON.stringify(r.body));
        await admin.auth.admin.updateUserById(a.id, { app_metadata: { role: null } });
        r = await call(t2); check('edge ON: revoked admin with aal2 token -> 403', r.status === 403, JSON.stringify(r.body));
        await admin.auth.admin.updateUserById(a.id, { app_metadata: { role: 'admin' } });
        await admin.auth.admin.updateUserById(b.id, { ban_duration: '1h' });
        r = await call(sb.token); check('edge: banned admin refused (GoTrue 401 or our 403)', r.status === 401 || r.status === 403, r.status + ' ' + JSON.stringify(r.body));
        await admin.auth.admin.updateUserById(b.id, { ban_duration: 'none' });
      }
      // The runtime's SUPABASE_SERVICE_ROLE_KEY is not necessarily the key in .env.staging (staging's is the
      // sb_secret_ form), so test the comparison itself in the Deno runtime, and its agreement with ===.
      const pair = async (a, b) => { const res = await fetch(`${E.url}/functions/v1/${edgeName}?mode=pair`, { method: 'POST', headers: { apikey: E.anon, Authorization: 'Bearer x', 'x-a': a, 'x-b': b } }); return (await res.json()).eq; };
      check('edge secretMatches: equal strings match', (await pair('s3cret-value', 's3cret-value')) === true);
      check('edge secretMatches: one character off rejected', (await pair('s3cret-value', 's3cret-valuX')) === false);
      check('edge secretMatches: prefix / longer / shorter rejected', (await pair('s3cret', 's3cret-value')) === false && (await pair('s3cret-value-x', 's3cret-value')) === false);
      check('edge secretMatches: empty never matches (unset secret)', (await pair('', '')) === false);
      r = await call(E.service, '?mode=service');
      check('edge: shared compare agrees with === on the real runtime key', r.body.bearer === r.body.strictEq && r.body.raw === r.body.strictEq, JSON.stringify(r.body));
      r = await call(E.anon, '?mode=service'); check('edge: anon key rejected as a service credential', r.body.bearer === false && r.body.raw === false, JSON.stringify(r.body));
    }

    // The real thing: enrol TOTP, challenge, verify, and use the genuine aal2 token.
    console.log('\n== real TOTP step-up');
    const e = await sa.c.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'sec05-verify' });
    if (e.error) {
      skipped('real TOTP enrol -> aal2', `${e.error.message}. Enable Auth > Multi-Factor > TOTP (enrol + verify) on staging, then re-run`);
    } else {
      const v = await sa.c.auth.mfa.challengeAndVerify({ factorId: e.data.id, code: totp(e.data.totp.secret) });
      check('TOTP challengeAndVerify succeeds', !v.error, v.error && v.error.message);
      const tok = (await sa.c.auth.getSession()).data.session.access_token;
      check('genuine token is aal2 (amr totp)', claimsOf(tok).aal === 'aal2' && claimsOf(tok).amr.some((x) => x.method === 'totp'));
      check('genuine aal2 admin token: release passes the gate', passedGate(await release(client(tok))));
      const rf = await sa.c.auth.refreshSession();
      check('aal2 survives a token refresh', claimsOf(rf.data.session.access_token).aal === 'aal2');
      check('the earlier aal1 token is still DENIED', denied(await release(client(t1))));
      if (edgeName) {
        const res = await fetch(`${E.url}/functions/v1/${edgeName}`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, apikey: E.anon } });
        check('edge: genuine aal2 admin token -> 200', res.status === 200, String(res.status));
      }
    }
  } finally {
    const off = await setFlag(false, false);
    console.log('flag switched OFF again:', off.error ? 'ERROR ' + off.error.message : JSON.stringify(off.data));
  }
  check('flag is OFF at the end', (await admin.from('admin_security_config').select('require_aal2').single()).data.require_aal2 === false);
  check('flag OFF: aal1 admin allowed again', passedGate(await release(client(t1))));
}

main()
  .catch((e) => { console.error('ERROR', e.stack || e.message); fail++; return setFlag(false, false).then(() => console.log('flag forced OFF after error')).catch(() => {}); })
  .finally(async () => {
    for (const id of created) await admin.auth.admin.deleteUser(id).catch(() => {});
    console.log(`\n${pass} passed, ${fail} failed, ${skip} skipped; ${created.length} disposable users removed`);
    process.exit(fail ? 1 : 0);
  });
