/* scripts/rls-policy-check/rules.js
 *
 * Pure analysis for the RLS regression check (trust-spine audit 2026-09-30,
 * "policy CI"). No database access here: check-rls-policies.js takes a
 * snapshot of the live catalog and hands it to analyze(), so the rules are
 * unit-testable (__tests__/unit/rls-policy-check.test.ts).
 *
 * Why it exists: 20260715i_sync_rls_policies_across_environments.sql
 * re-created permissive policies that earlier hardening had removed.
 * Permissive policies are OR'd, so one extra policy silently reopened
 * "anyone can resolve any dispute" and "suspended accounts can post".
 * Nothing noticed for 2.5 months.
 *
 * Two tiers:
 *   protected tables (manifest.protected) -- strict. Live policies must equal
 *     the manifest exactly, at most one permissive policy per command, exact
 *     anon/authenticated grants, required guard triggers present + enabled.
 *   everything else -- ratchet. Today's findings are listed in
 *     manifest.baseline; any NEW finding fails:
 *       multi_permissive:<table>:<cmd>   >1 permissive policy for a command
 *       self_only_update:<table>:<name>  UPDATE policy that is only
 *                                        "auth.uid() = col" on a table with
 *                                        lifecycle/money columns and no
 *                                        declared guard trigger
 *       dangerous_grant:<table>:<role>:<priv>  TRUNCATE/TRIGGER/REFERENCES to
 *                                        anon/authenticated (TRUNCATE bypasses RLS)
 *
 * Elevated functions (manifest.client_functions) work the other way round: the
 * manifest lists every one the app's roles may call, and any other that is open
 * is reported. See openFunctions().
 *
 * File storage (manifest.storage) is checked separately, see analyzeStorage().
 * The policies there live in another schema and were made in the dashboard, so
 * until 2026-12 this check could not see that every chat photo, dispute file
 * and completion photo could be listed with the public key (#1161).
 */

const COMMANDS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
const DANGEROUS_PRIVILEGES = ['TRUNCATE', 'TRIGGER', 'REFERENCES'];
const CLIENT_ROLES = ['anon', 'authenticated'];

/**
 * Collapse whitespace and numeric-literal casts so cosmetic deparse differences
 * never matter. Postgres prints `rating >= 1` against an integer column but
 * `rating >= (1)::numeric` against a numeric one (ratings.rating is integer on
 * prod, numeric on staging); the policies are logically identical.
 */
function norm(expr) {
  return expr == null
    ? null
    : String(expr)
        .replace(/\s+/g, ' ')
        .replace(/\((-?\d+(?:\.\d+)?)\)::(?:numeric|integer|int4|int8|bigint|smallint)\b/g, '$1')
        .trim();
}

function normRoles(roles) {
  if (Array.isArray(roles)) return [...roles].sort();
  return String(roles || '')
    .replace(/[{}]/g, '')
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean)
    .sort();
}

/**
 * A trigger only guards ordinary client writes in states 'O' (origin, the
 * default) and 'A' (always). 'D' is disabled and 'R' fires only when
 * session_replication_role = replica, which PostgREST never sets.
 */
function triggerActive(t) {
  return Boolean(t) && (t.enabled === 'O' || t.enabled === 'A');
}

function expandCommands(cmd) {
  return cmd === 'ALL' ? COMMANDS : [cmd];
}

/** "auth.uid() = col" / "col = (SELECT auth.uid() AS uid)" and nothing else. */
function isSelfOnly(expr) {
  if (!expr) return false;
  const e = String(expr).toLowerCase().replace(/\s+/g, '');
  const uid = '(?:\\(selectauth\\.uid\\(\\)asuid\\)|auth\\.uid\\(\\))';
  const re = new RegExp(`^\\(*(?:${uid}=\\(*\\w+\\)*|\\w+=${uid})\\)*$`);
  return re.test(e);
}

/**
 * Permissive policies for `cmd` that are OR'd together for some client role.
 *
 * Postgres combines only the policies that apply to the querying role, so a
 * policy TO anon and a policy TO authenticated never widen each other (SEC-04
 * splits ratings' reputation read exactly that way, because is_admin() has no
 * anon EXECUTE). A policy TO public applies to both client roles. Policies
 * for other roles (service_role bypasses RLS anyway) are not client-facing.
 *
 * Returns each overlapping set once (a set shared by anon and authenticated,
 * e.g. two TO public policies, is reported a single time).
 */
function overlappingPermissive(policies, cmd) {
  const permissive = policies.filter(
    (p) => p.permissive === 'PERMISSIVE' && expandCommands(p.cmd).includes(cmd)
  );
  const sets = new Map();
  for (const role of CLIENT_ROLES) {
    const applies = permissive.filter((p) => {
      const roles = normRoles(p.roles);
      return roles.includes(role) || roles.includes('public');
    });
    if (applies.length > 1) {
      const names = applies.map((p) => p.policyname).sort();
      sets.set(names.join('\u0000'), applies);
    }
  }
  return [...sets.values()];
}

/**
 * What a policy on a restricted bucket may be conditioned on. Matched against
 * the expression Postgres prints back, so both spellings of auth.uid() count.
 */
const STORAGE_CONDITIONS = {
  // The row's uploader is the caller.
  uploader: /\bowner(_id)?\b/,
  // The file sits in a folder named after the caller.
  own_folder: /storage\.foldername\(name\)\)\[1\]/,
  admin: /\bis_admin\(\)/,
  // The caller has a part in the conversation, job or dispute in the path.
  private_media: /\bcan_read_private_media\(name\)/,
};

/**
 * File storage. Two rules:
 *   buckets             a bucket is public or private as the manifest says.
 *                       A live bucket the manifest does not know is a warning:
 *                       buckets are made in the dashboard, on one environment
 *                       at a time.
 *   restricted_buckets  a policy that lets a client role read object rows
 *                       (which is what listing a bucket is, even a public one)
 *                       must carry one of the named conditions. A policy with
 *                       no bucket condition reaches every bucket, so it is
 *                       judged against all of them.
 */
function analyzeStorage(storage, spec) {
  const errors = [];
  const warnings = [];
  if (!spec) return { errors, warnings };
  if (!storage) {
    errors.push('storage: the snapshot has no storage section, so buckets and file policies were NOT checked');
    return { errors, warnings };
  }

  const live = new Map((storage.buckets || []).map((b) => [b.id, b]));
  for (const [bucket, want] of Object.entries(spec.buckets || {})) {
    const have = live.get(bucket);
    if (!have) {
      if (!want.optional) errors.push(`storage: bucket ${bucket} is missing`);
    } else if (Boolean(have.public) !== Boolean(want.public)) {
      errors.push(`storage: bucket ${bucket} is ${have.public ? 'PUBLIC' : 'private'}, expected ${want.public ? 'public' : 'private'}`);
    }
  }
  for (const bucket of live.keys()) {
    if (!(spec.buckets || {})[bucket]) {
      warnings.push(`storage: bucket ${bucket} is not in the manifest; add it with the visibility it should have`);
    }
  }

  const readable = (storage.policies || []).filter((p) => {
    const roles = normRoles(p.roles);
    return (
      p.permissive === 'PERMISSIVE' &&
      expandCommands(p.cmd).includes('SELECT') &&
      (roles.includes('public') || CLIENT_ROLES.some((r) => roles.includes(r)))
    );
  });
  for (const [bucket, conditions] of Object.entries(spec.restricted_buckets || {})) {
    if (!live.has(bucket)) continue;
    const allowed = conditions.map((name) => {
      if (!STORAGE_CONDITIONS[name]) throw new Error(`storage.restricted_buckets.${bucket}: unknown condition "${name}"`);
      return STORAGE_CONDITIONS[name];
    });
    for (const p of readable) {
      const qual = norm(p.qual) || '';
      const reaches = qual.includes(`'${bucket}'`) || !/\bbucket_id\b/.test(qual);
      if (reaches && !allowed.some((re) => re.test(qual))) {
        errors.push(
          `storage: policy "${p.policyname}" lets ${normRoles(p.roles).join(', ')} list every file in ${bucket} (needs one of: ${conditions.join(', ')})`
        );
      }
    }
  }
  return { errors, warnings };
}

function policyKey(p) {
  return JSON.stringify([
    p.policyname,
    p.cmd,
    p.permissive,
    normRoles(p.roles),
    norm(p.qual),
    norm(p.with_check),
  ]);
}

/**
 * @param {object} snapshot  { policies, grants, triggers, columns, functions }
 *   policies:  [{ tablename, policyname, permissive, cmd, roles, qual, with_check }]
 *   grants:    [{ table_name, grantee, privilege_type }]
 *   triggers:  [{ table_name, tgname, enabled }]   enabled: 'O' | 'D' | 'R' | 'A'
 *              (only 'O' and 'A' fire for ordinary client writes)
 *   tables:    [{ table_name, rls_enabled }]
 *   column_grants: [{ table_name, column_name, grantee, privilege_type }]
 *              column-level grants only (pg_attribute.attacl), not table-wide ones
 *   columns:   [{ table_name, column_name }]
 *   functions: [{ signature, grantees: string[], elevated, checks_caller }]
 *              grantees of EXECUTE; elevated: SECURITY DEFINER, not a trigger
 *              function, not from an extension
 *   storage:   { buckets: [{ id, public }], policies: [same shape as above] }
 * @param {object} manifest  supabase/security/rls-manifest.json
 * @returns {{ errors: string[], warnings: string[], findings: string[], openFunctions: string[] }}
 *   openFunctions is kept apart from errors so the caller can decide how loud to
 *   be: see check-rls-policies.js.
 */
function analyze(snapshot, manifest) {
  const errors = [];
  const warnings = [];
  const findings = [];
  const protectedTables = manifest.protected || {};
  const baseline = new Set(manifest.baseline || []);
  const guarded = manifest.guarded_tables || {};
  const sensitiveColumns = new Set(manifest.sensitive_columns || []);

  const byTable = new Map();
  for (const p of snapshot.policies) {
    if (!byTable.has(p.tablename)) byTable.set(p.tablename, []);
    byTable.get(p.tablename).push(p);
  }
  const triggerOn = (table, name) =>
    snapshot.triggers.find((t) => t.table_name === table && t.tgname === name);

  // ── Tier 1: protected tables ────────────────────────────────────────────
  for (const [table, spec] of Object.entries(protectedTables)) {
    // spec.commands narrows a table to the commands the manifest owns (the
    // rest of that table's policies fall back to the ratchet).
    const owns = (p) => !spec.commands || expandCommands(p.cmd).some((c) => spec.commands.includes(c));
    const live = (byTable.get(table) || []).filter(owns);

    // Policies and grants say nothing if row-level security is switched off:
    // ALTER TABLE ... DISABLE ROW LEVEL SECURITY leaves both untouched.
    const tableInfo = (snapshot.tables || []).find((t) => t.table_name === table);
    if (!tableInfo) errors.push(`${table}: protected table does not exist`);
    else if (!tableInfo.rls_enabled) errors.push(`${table}: row-level security is DISABLED`);

    if (spec.policies) {
      const liveKeys = new Map(live.map((p) => [policyKey(p), p]));
      const wantKeys = new Map(spec.policies.map((p) => [policyKey(p), p]));
      for (const [k, p] of liveKeys) {
        if (!wantKeys.has(k)) {
          errors.push(`${table}: unexpected or modified policy "${p.policyname}" (${p.cmd}, ${p.permissive})`);
        }
      }
      for (const [k, p] of wantKeys) {
        if (!liveKeys.has(k)) errors.push(`${table}: expected policy "${p.policyname}" (${p.cmd}) is missing or differs`);
      }
    }

    for (const cmd of spec.commands || COMMANDS) {
      for (const permissive of overlappingPermissive(live, cmd)) {
        errors.push(
          `${table}: ${permissive.length} permissive ${cmd} policies (${permissive
            .map((p) => p.policyname)
            .join(', ')}) -- permissive policies are OR'd; keep one`
        );
      }
    }

    if (spec.grants) {
      for (const role of CLIENT_ROLES) {
        const want = [...(spec.grants[role] || [])].sort();
        const have = snapshot.grants
          .filter((g) => g.table_name === table && g.grantee === role)
          .map((g) => g.privilege_type)
          .sort();
        const extra = have.filter((x) => !want.includes(x));
        const missing = want.filter((x) => !have.includes(x));
        if (extra.length) errors.push(`${table}: unexpected ${role} grant(s): ${extra.join(', ')}`);
        if (missing.length) errors.push(`${table}: missing ${role} grant(s): ${missing.join(', ')}`);
      }
    }

    // Privileges a client role must not hold, for a table whose other grants
    // are not worth pinning exactly.
    if (spec.forbid_grants) {
      for (const role of CLIENT_ROLES) {
        const banned = spec.forbid_grants[role] || [];
        const held = snapshot.grants
          .filter((g) => g.table_name === table && g.grantee === role && banned.includes(g.privilege_type))
          .map((g) => g.privilege_type)
          .sort();
        if (held.length) errors.push(`${table}: ${role} must not have: ${held.join(', ')}`);
      }
    }

    // Column-level grants (e.g. UPDATE limited to the response columns) are
    // invisible to role_table_grants, so they are compared separately.
    if (spec.column_grants) {
      for (const role of CLIENT_ROLES) {
        const wantByPriv = spec.column_grants[role] || {};
        const haveByPriv = {};
        for (const g of snapshot.column_grants || []) {
          if (g.table_name !== table || g.grantee !== role) continue;
          (haveByPriv[g.privilege_type] = haveByPriv[g.privilege_type] || []).push(g.column_name);
        }
        for (const priv of new Set([...Object.keys(wantByPriv), ...Object.keys(haveByPriv)])) {
          const want = wantByPriv[priv] || [];
          const have = haveByPriv[priv] || [];
          const extra = have.filter((c) => !want.includes(c)).sort();
          const missing = want.filter((c) => !have.includes(c)).sort();
          if (extra.length) errors.push(`${table}: unexpected ${role} column ${priv} grant(s) on: ${extra.join(', ')}`);
          if (missing.length) errors.push(`${table}: missing ${role} column ${priv} grant(s) on: ${missing.join(', ')}`);
        }
      }
    }

    for (const name of spec.required_triggers || []) {
      const t = triggerOn(table, name);
      if (!t) errors.push(`${table}: required guard trigger ${name} is missing`);
      else if (t.enabled === 'D') errors.push(`${table}: required guard trigger ${name} is DISABLED`);
      else if (!triggerActive(t)) {
        errors.push(`${table}: required guard trigger ${name} does not fire for client writes (state ${t.enabled}; only O/A are effective)`);
      }
    }
  }

  for (const fn of manifest.functions || []) {
    const live = (snapshot.functions || []).find((f) => f.signature === fn.signature);
    if (!live) {
      errors.push(`function ${fn.signature} is missing`);
      continue;
    }
    for (const role of fn.forbid_execute || []) {
      if (live.grantees.includes(role)) errors.push(`function ${fn.signature} is executable by ${role}`);
    }
    // The other direction: a client-facing RPC that must stay callable, so a
    // later "revoke from anon" hardening pass can't silently break its caller
    // (is_username_available is the sign-up form's only view of taken names).
    for (const role of fn.require_execute || []) {
      if (!live.grantees.includes(role)) errors.push(`function ${fn.signature} is not executable by ${role}`);
    }
  }

  // ── Tier 2: ratchet over every public table ─────────────────────────────
  for (const [table, policies] of byTable) {
    for (const cmd of COMMANDS) {
      if (overlappingPermissive(policies, cmd).length > 0) findings.push(`multi_permissive:${table}:${cmd}`);
    }

    const hasSensitive = snapshot.columns.some(
      (c) => c.table_name === table && sensitiveColumns.has(c.column_name)
    );
    if (hasSensitive) {
      const guardName = guarded[table];
      const guardOk = guardName && triggerActive(triggerOn(table, guardName));
      for (const p of policies) {
        if (!expandCommands(p.cmd).includes('UPDATE')) continue;
        if (isSelfOnly(p.qual) && (p.with_check == null || isSelfOnly(p.with_check)) && !guardOk) {
          findings.push(`self_only_update:${table}:${p.policyname}`);
        }
      }
    }
  }

  for (const g of snapshot.grants) {
    if (CLIENT_ROLES.includes(g.grantee) && DANGEROUS_PRIVILEGES.includes(g.privilege_type)) {
      findings.push(`dangerous_grant:${g.table_name}:${g.grantee}:${g.privilege_type}`);
    }
  }

  const uniqueFindings = [...new Set(findings)].sort();
  for (const f of uniqueFindings) {
    const [kind, table, cmdOrName] = f.split(':');
    const spec = protectedTables[table];
    // Already judged strictly above, unless the manifest only owns some
    // commands of this table and the finding is about another one.
    if (spec && !(kind === 'multi_permissive' && spec.commands && !spec.commands.includes(cmdOrName))) continue;
    if (!baseline.has(f)) errors.push(`new finding (not in baseline): ${f}`);
  }
  const live = new Set(uniqueFindings);
  for (const b of baseline) {
    if (!live.has(b)) warnings.push(`baseline entry no longer present (can be removed): ${b}`);
  }

  const storage = analyzeStorage(snapshot.storage, manifest.storage);
  errors.push(...storage.errors);
  warnings.push(...storage.warnings);

  return { errors, warnings, findings: uniqueFindings, openFunctions: openFunctions(snapshot.functions, manifest.client_functions) };
}

/**
 * Elevated functions the app's roles can call that the manifest doesn't list.
 *
 * Postgres lets everyone run a new function, and Supabase grants it to the
 * app's roles on top, so every one that a migration forgets to close is an open
 * door that skips row security (#1218). Listing the closed ones can't catch the
 * next one. This lists the open ones instead.
 *
 * One that never looks at who is calling also needs a written reason, because
 * row security will not stop it either.
 */
function openFunctions(functions, allowed) {
  if (!allowed) return [];
  const problems = [];
  const reasons = allowed.no_caller_check || {};
  for (const f of functions || []) {
    if (!f.elevated) continue;
    const open = CLIENT_ROLES.filter((role) => f.grantees.includes(role));
    const unlisted = open.filter((role) => !(allowed[role] || []).includes(f.signature));
    if (unlisted.length > 0) problems.push(`${f.signature} can be called by ${unlisted.join(' and ')} and is not listed`);
    else if (open.length > 0 && !f.checks_caller && !reasons[f.signature]) {
      problems.push(`${f.signature} is open to clients and never checks who is calling`);
    }
  }
  return problems.sort();
}

/**
 * What to print for a result, and which of it fails the run.
 *
 * Staging is where a pull request's migration is judged, so an unlisted open
 * function fails there. On production it warns: one that only exists there
 * should be looked at, not block an unrelated deploy.
 *
 * This repository is public and so are its CI logs. For production they never
 * name a function that is open and shouldn't be.
 */
function report(result, { production = false, publicLog = false } = {}) {
  const errors = [...result.errors];
  const warnings = [...result.warnings];
  const open = result.openFunctions || [];
  if (!production) errors.push(...open.map((f) => `elevated function ${f}`));
  else if (!publicLog) warnings.push(...open.map((f) => `elevated function ${f}`));
  else if (open.length > 0) {
    warnings.push(`${open.length} elevated function(s) open to clients and not in manifest.client_functions (not named in public logs: run this locally)`);
  }
  const hide = (line) =>
    production && publicLog && /^function .+ is executable by /.test(line)
      ? 'a server-only function is open to clients (not named in public logs: run this locally)'
      : line;
  return { errors: errors.map(hide), warnings };
}

module.exports = { analyze, analyzeStorage, isSelfOnly, norm, normRoles, openFunctions, policyKey, report };
