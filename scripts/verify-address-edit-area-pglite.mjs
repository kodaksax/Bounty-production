/* scripts/verify-address-edit-area-pglite.mjs
 *
 * Functional checks for
 *   supabase/migrations/20261223130000_address_edit_clears_stale_area.sql
 * (#1150) on an in-process PostgreSQL with PostGIS (PGlite).
 *
 * The location-privacy pieces (private table, label functions, both
 * triggers) are loaded verbatim from 20261001160000_bounty_location_privacy.sql,
 * so the checks first show the bug on the old trigger, then the fix, then that
 * the rollback file restores the old behaviour.
 *
 * Usage:
 *   npm i --no-save @electric-sql/pglite @electric-sql/pglite-postgis   (or set PGLITE_DIR)
 *   node scripts/verify-address-edit-area-pglite.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(process.env.PGLITE_DIR ? path.join(process.env.PGLITE_DIR, 'noop.js') : import.meta.url);
const { PGlite } = await import(pathToFileURL(req.resolve('@electric-sql/pglite')).href);
const { postgis } = await import(pathToFileURL(req.resolve('@electric-sql/pglite-postgis')).href);

const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const PRIVACY = read('supabase/migrations/20261001160000_bounty_location_privacy.sql');
const UP = read('supabase/migrations/20261223130000_address_edit_clears_stale_area.sql');
const DOWN = read('supabase/rollbacks/production/20261223130000_address_edit_clears_stale_area.down.sql');

/** The text between two markers of the privacy migration, markers excluded. */
function between(startMarker, endMarker) {
  const start = PRIVACY.indexOf(startMarker);
  const end = PRIVACY.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`marker not found: ${startMarker} / ${endMarker}`);
  return PRIVACY.slice(start, end);
}
const PRIVATE_TABLE = between('CREATE TABLE IF NOT EXISTS public.bounty_private_locations', '-- Pre-image of every row');
const LABELS_AND_TRIGGERS = between('-- ─── 3. Public label functions', '-- ─── 5. Exact-location read path');

const db = await PGlite.create({ extensions: { postgis } });
const q = (sql, params) => db.query(sql, params);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ok  ', name); }
  else { fail++; console.log('  FAIL', name, detail !== undefined ? JSON.stringify(detail) : ''); }
}

await db.exec(`
  CREATE SCHEMA extensions;
  CREATE EXTENSION postgis SCHEMA extensions;
  SET search_path TO public, extensions;
  CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role;
  CREATE TYPE work_type_enum AS ENUM ('online','in_person');
  CREATE TABLE public.bounties (
    id uuid PRIMARY KEY, title text, work_type work_type_enum,
    location text, latitude double precision, longitude double precision, unit text,
    neighborhood text, zip_code text,
    approx_latitude double precision, approx_longitude double precision,
    geom extensions.geography(Point, 4326));
`);
await db.exec(PRIVATE_TABLE);
await db.exec(LABELS_AND_TRIGGERS);

const ID = {
  a: '10000000-0000-4000-8000-000000000001',
  b: '10000000-0000-4000-8000-000000000002',
  c: '10000000-0000-4000-8000-000000000003',
  d: '10000000-0000-4000-8000-000000000004',
  e: '10000000-0000-4000-8000-000000000005',
};
// Towson, MD; the new address is in Annapolis.
const TOWSON = { lat: 39.4015, lng: -76.6019 };
const ANNAPOLIS = { lat: 38.9784, lng: -76.4922 };

async function post(id) {
  await q(
    `INSERT INTO bounties (id, title, work_type, location, latitude, longitude, neighborhood, zip_code)
     VALUES ($1, 'Haul a couch', 'in_person', '1 York Rd, Towson, MD 21204', $2, $3, 'Towson', '21204')`,
    [id, TOWSON.lat, TOWSON.lng]
  );
}
const row = async (id) =>
  (await q(
    `SELECT b.location, b.neighborhood, b.zip_code, b.approx_latitude, b.geom IS NOT NULL AS has_geom,
            p.address
       FROM bounties b LEFT JOIN bounty_private_locations p ON p.bounty_id = b.id WHERE b.id = $1`,
    [id]
  )).rows[0];

// An installed build round-trips the row: every column it read, with only the
// address text changed. Public latitude/longitude read back as NULL.
async function editAddressOnly(id, address) {
  const before = await row(id);
  await q(`UPDATE bounties SET location = $2, neighborhood = $3, zip_code = $4,
                               latitude = NULL, longitude = NULL WHERE id = $1`,
    [id, address, before.neighborhood, before.zip_code]);
}

// ── The old trigger (20261001160000): the bug ───────────────────────────────
console.log('\nOld trigger (20261001160000)');
await post(ID.a);
const posted = await row(ID.a);
check('posting with a point stores the area and a map point',
  posted.neighborhood === 'Towson' && posted.zip_code === '21204' && posted.has_geom && posted.location === 'Towson, MD', posted);
await editAddressOnly(ID.a, '5 Main St, Annapolis, MD 21401');
const oldEdit = await row(ID.a);
check('bug reproduced: the map point is cleared but "Towson" and 21204 stay',
  !oldEdit.has_geom && oldEdit.neighborhood === 'Towson' && oldEdit.zip_code === '21204', oldEdit);

// ── The fix ─────────────────────────────────────────────────────────────────
console.log('\nNew trigger (20261223130000)');
await db.exec(UP);

await post(ID.b);
await editAddressOnly(ID.b, '5 Main St, Annapolis, MD 21401');
const fixed = await row(ID.b);
check('address-only edit clears the old neighborhood', fixed.neighborhood === null, fixed);
check('… takes the ZIP from the new address', fixed.zip_code === '21401', fixed);
check('… labels the job with the new city', fixed.location === 'Annapolis, MD', fixed);
check('… still clears the stale map point', !fixed.has_geom && fixed.approx_latitude === null, fixed);
check('… stores the new exact address privately', fixed.address === '5 Main St, Annapolis, MD 21401', fixed);

await post(ID.c);
await editAddressOnly(ID.c, '5 Main Street, Annapolis, Maryland');
const noZip = await row(ID.c);
check('a new address with no ZIP clears the old one', noZip.zip_code === null && noZip.neighborhood === null, noZip);

await post(ID.d);
await q(`UPDATE bounties SET location = '12 Spa Rd, Annapolis, MD 21403', neighborhood = 'Eastport', zip_code = '21403'
          WHERE id = $1`, [ID.d]);
const sentArea = await row(ID.d);
check('an edit that sends its own neighborhood and ZIP keeps them',
  sentArea.neighborhood === 'Eastport' && sentArea.zip_code === '21403', sentArea);

await post(ID.e);
await q(`UPDATE bounties SET location = '5 Main St, Annapolis, MD 21401', latitude = $2, longitude = $3,
                             neighborhood = 'Towson', zip_code = '21204' WHERE id = $1`,
  [ID.e, ANNAPOLIS.lat, ANNAPOLIS.lng]);
const withPoint = await row(ID.e);
check('an edit with coordinates behaves as before (point set, area as sent)',
  withPoint.has_geom && withPoint.neighborhood === 'Towson' && withPoint.zip_code === '21204', withPoint);

await q(`UPDATE bounties SET title = 'Haul two couches' WHERE id = $1`, [ID.e]);
const untouched = await row(ID.e);
check('an edit that leaves the address alone changes nothing about the place',
  untouched.has_geom && untouched.neighborhood === 'Towson' && untouched.zip_code === '21204', untouched);

const acl = (await q(`SELECT has_function_privilege('authenticated', 'public.fn_bounties_privatize_location()', 'EXECUTE') AS can`)).rows[0];
check('clients still cannot call the trigger function', acl.can === false, acl);

// ── Rollback ────────────────────────────────────────────────────────────────
console.log('\nRollback');
await db.exec(DOWN);
await q(`UPDATE bounties SET location = '1 York Rd, Towson, MD 21204', latitude = $2, longitude = $3,
                             neighborhood = 'Towson', zip_code = '21204' WHERE id = $1`, [ID.b, TOWSON.lat, TOWSON.lng]);
await editAddressOnly(ID.b, '5 Main St, Annapolis, MD 21401');
const rolledBack = await row(ID.b);
check('the rollback restores the old behaviour', rolledBack.neighborhood === 'Towson' && rolledBack.zip_code === '21204', rolledBack);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
