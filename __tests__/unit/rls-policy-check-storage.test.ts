/* eslint-disable @typescript-eslint/no-require-imports -- rules.js is a plain CommonJS script shared with scripts/check-rls-policies.js */
/**
 * The storage half of the RLS gate (#1161), and the rule that a client role
 * must not hold certain privileges (#1162).
 *
 * Before these, the gate read only the `public` schema: a dashboard-made
 * policy that let anyone list every chat photo and dispute file passed every
 * check for months.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const { analyze, analyzeStorage } = require('../../scripts/rls-policy-check/rules');

const ROOT = join(__dirname, '../..');
const manifestText = readFileSync(join(ROOT, 'supabase/security/rls-manifest.json'), 'utf8');
const manifest = JSON.parse(manifestText);

const file = (policyname: string, qual: string, over: Record<string, unknown> = {}) => ({
  policyname, permissive: 'PERMISSIVE', cmd: 'SELECT', roles: '{public}', qual, with_check: null, ...over,
});
const liveBuckets = () =>
  Object.entries(manifest.storage.buckets as Record<string, { public: boolean }>).map(([id, b]) => ({ id, public: b.public }));

// What the two migrations leave behind, as Postgres prints it back.
const cleanPolicies = () => [
  file('Uploaders can read their own attachments',
    "((bucket_id = ANY (ARRAY['bounty-attachments'::text, 'attachments'::text])) AND (owner = ( SELECT auth.uid() AS uid)))",
    { roles: '{authenticated}' }),
  file('Admins can read all feedback screenshots',
    "((bucket_id = 'feedback-screenshots'::text) AND ( SELECT is_admin() AS is_admin))", { roles: '{authenticated}' }),
  file('Users can read their own feedback screenshots',
    "((bucket_id = 'feedback-screenshots'::text) AND ((storage.foldername(name))[1] = (auth.uid())::text))", { roles: '{authenticated}' }),
  file('Anyone can view profile images', "(bucket_id = 'profiles'::text)"),
  file('Private media: people involved can open',
    "((bucket_id = 'private-media'::text) AND can_read_private_media(name))", { roles: '{authenticated}' }),
];
const run = (policies = cleanPolicies(), buckets = liveBuckets()) => analyzeStorage({ policies, buckets }, manifest.storage);

describe('storage rules', () => {
  it('passes on the state the migrations leave behind', () => {
    expect(run()).toEqual({ errors: [], warnings: [] });
  });

  it('fails on the policy behind #1161, whatever it is called', () => {
    const { errors } = run([...cleanPolicies(), file('Anyone can read bounty attachments dbz0r2_0', "(bucket_id = 'bounty-attachments'::text)")]);
    expect(errors).toEqual([expect.stringContaining('lets public list every file in bounty-attachments')]);
  });

  it('fails when every signed-in person can list a restricted bucket', () => {
    const { errors } = run([...cleanPolicies(), file('Users can read attachments', "(bucket_id = 'attachments'::text)", { roles: '{authenticated}' })]);
    expect(errors).toEqual([expect.stringContaining('lets authenticated list every file in attachments')]);
  });

  it('judges a policy with no bucket condition against every restricted bucket', () => {
    const { errors } = run([...cleanPolicies(), file('Read everything', 'true', { roles: '{authenticated}' })]);
    expect(errors).toHaveLength(Object.keys(manifest.storage.restricted_buckets).length);
  });

  it('counts an ALL policy as a read', () => {
    const { errors } = run([...cleanPolicies(), file('Manage', "(bucket_id = 'verification-docs'::text)", { cmd: 'ALL', roles: '{authenticated}' })]);
    expect(errors).toEqual([expect.stringContaining('verification-docs')]);
  });

  it('fails when an admin read trusts profiles.role instead of is_admin()', () => {
    const { errors } = run([
      file('Admins can read all feedback screenshots',
        "((bucket_id = 'feedback-screenshots'::text) AND (EXISTS ( SELECT 1 FROM profiles WHERE ((profiles.id = auth.uid()) AND (profiles.role = 'admin'::text)))))",
        { roles: '{authenticated}' }),
    ]);
    expect(errors).toEqual([expect.stringContaining('needs one of: own_folder, admin')]);
  });

  it('ignores uploads, restrictive policies and the service role', () => {
    const { errors } = run([
      ...cleanPolicies(),
      file('Upload', null as unknown as string, { cmd: 'INSERT', roles: '{authenticated}' }),
      file('Deny', 'false', { permissive: 'RESTRICTIVE' }),
      file('Server', 'true', { roles: '{service_role}' }),
    ]);
    expect(errors).toEqual([]);
  });

  it('fails when a private bucket has been made public', () => {
    const { errors } = run(cleanPolicies(), liveBuckets().map((b) => (b.id === 'verification-docs' ? { ...b, public: true } : b)));
    expect(errors).toEqual(['storage: bucket verification-docs is PUBLIC, expected private']);
  });

  it('warns about a bucket nobody has reviewed, and allows ones only some environments have', () => {
    const { errors, warnings } = run(cleanPolicies(), [...liveBuckets().filter((b) => b.id !== 'attachments'), { id: 'scratch', public: true }]);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining('bucket scratch is not in the manifest')]);
  });

  it('does not read a missing snapshot as a pass', () => {
    expect(analyzeStorage(undefined, manifest.storage).errors).toEqual([expect.stringContaining('NOT checked')]);
  });

  it('is part of the gate, not a separate script', () => {
    const snapshot = { policies: [], grants: [], triggers: [], columns: [], tables: [], functions: [], column_grants: [], storage: { buckets: liveBuckets(), policies: [file('x', "(bucket_id = 'bounty-attachments'::text)")] } };
    expect(analyze(snapshot, { storage: manifest.storage }).errors).toEqual([expect.stringContaining('bounty-attachments')]);
    expect(readFileSync(join(ROOT, 'scripts/check-rls-policies.js'), 'utf8')).toContain("WHERE schemaname = 'storage' AND tablename = 'objects'");
  });
});

describe('forbid_grants', () => {
  const snapshot = (privilege: string, grantee = 'authenticated') => ({
    policies: [], triggers: [], columns: [], functions: [], column_grants: [],
    tables: [{ table_name: 'conversation_participants', rls_enabled: true }],
    grants: [{ table_name: 'conversation_participants', grantee, privilege_type: privilege }],
  });
  const spec = { protected: { conversation_participants: { forbid_grants: { anon: ['INSERT'], authenticated: ['INSERT', 'UPDATE'] } } } };

  it('fails when the role holds one of them', () => {
    expect(analyze(snapshot('INSERT'), spec).errors).toEqual(['conversation_participants: authenticated must not have: INSERT']);
    expect(analyze(snapshot('INSERT', 'anon'), spec).errors).toEqual(['conversation_participants: anon must not have: INSERT']);
  });

  it('says nothing about the others', () => {
    expect(analyze(snapshot('SELECT'), spec).errors).toEqual([]);
  });
});

describe('the manifest', () => {
  it('has no duplicate keys (JSON.parse keeps the last one and drops the other check)', () => {
    // Objects only repeat a key when a merge glued two entries together, as
    // happened to fn_backfill_bounty_location_privacy.
    const stack: Set<string>[] = [];
    const duplicates: string[] = [];
    for (const [token, key] of manifestText.matchAll(/"((?:[^"\\]|\\.)*)"(?=\s*:)|"(?:[^"\\]|\\.)*"|[{}]/g)) {
      if (token === '{') stack.push(new Set());
      else if (token === '}') stack.pop();
      else if (key !== undefined) {
        const seen = stack[stack.length - 1];
        if (seen.has(key)) duplicates.push(key);
        seen.add(key);
      }
    }
    expect(duplicates).toEqual([]);
  });

  it('keeps conversation membership in the server’s hands', () => {
    for (const table of ['conversations', 'conversation_participants']) {
      expect(manifest.protected[table].forbid_grants.authenticated).toEqual(expect.arrayContaining(['INSERT', 'UPDATE', 'DELETE']));
      expect(manifest.protected[table].forbid_grants.anon).toEqual(expect.arrayContaining(['INSERT', 'UPDATE', 'DELETE']));
    }
    const movable = manifest.protected.conversation_participants.column_grants.authenticated.UPDATE;
    expect(movable).not.toEqual(expect.arrayContaining(['conversation_id']));
    expect(movable).not.toEqual(expect.arrayContaining(['user_id']));
  });
});
