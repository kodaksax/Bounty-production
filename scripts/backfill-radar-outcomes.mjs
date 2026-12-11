/* scripts/backfill-radar-outcomes.mjs
 *
 * Fills payment_radar_outcomes from Stripe's past charges, so the release
 * review rule can see Radar history from before the webhook started storing it.
 * Reads Stripe only. Writes nothing without --apply.
 *
 *   STRIPE_SECRET_KEY=... SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
 *     node scripts/backfill-radar-outcomes.mjs [--days=180] [--apply]
 *
 * Reversible: delete from payment_radar_outcomes where source = 'backfill';
 */
const { STRIPE_SECRET_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!STRIPE_SECRET_KEY || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Set STRIPE_SECRET_KEY, SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(1);
}
const apply = process.argv.includes('--apply');
const days = Number(process.argv.find(a => a.startsWith('--days='))?.slice(7) ?? 180);
const since = Math.floor(Date.now() / 1000) - days * 86400;

async function get(url, headers) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${res.status} ${new URL(url).pathname}: ${await res.text()}`);
  return res.json();
}
const stripe = path =>
  get(`https://api.stripe.com/v1/${path}`, { Authorization: `Bearer ${STRIPE_SECRET_KEY}` });
const db = {
  apikey: SUPABASE_SERVICE_ROLE_KEY,
  Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
};

const userByCustomer = new Map();
async function userFor(charge) {
  const meta = charge.metadata?.user_id ?? charge.payment_intent?.metadata?.user_id;
  if (meta) return meta;
  const customer = typeof charge.customer === 'string' ? charge.customer : charge.customer?.id;
  if (!customer) return null;
  if (!userByCustomer.has(customer)) {
    const rows = await get(
      `${SUPABASE_URL}/rest/v1/profiles?select=id&stripe_customer_id=eq.${encodeURIComponent(customer)}&limit=1`,
      db
    );
    userByCustomer.set(customer, rows[0]?.id ?? null);
  }
  return userByCustomer.get(customer);
}

const totals = { charges: 0, matched: 0, unmatched: 0, written: 0, byLevel: {}, blocked: 0 };
let startingAfter = '';
for (;;) {
  const page = await stripe(
    `charges?limit=100&created[gte]=${since}&expand[]=data.payment_intent${startingAfter}`
  );
  for (const charge of page.data) {
    totals.charges++;
    const userId = await userFor(charge);
    if (!userId) {
      totals.unmatched++;
      continue;
    }
    totals.matched++;
    const level = charge.outcome?.risk_level ?? 'none';
    totals.byLevel[level] = (totals.byLevel[level] ?? 0) + 1;
    if (charge.outcome?.type === 'blocked') totals.blocked++;
    if (!apply) continue;
    const intent = charge.payment_intent;
    const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/fn_record_radar_outcome`, {
      method: 'POST',
      headers: { ...db, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        p_user_id: userId,
        p_charge_id: charge.id,
        p_payment_intent_id: typeof intent === 'string' ? intent : (intent?.id ?? null),
        p_purpose: intent?.metadata?.purpose ?? null,
        p_amount: charge.amount / 100,
        p_outcome_type: charge.outcome?.type ?? null,
        p_risk_level: charge.outcome?.risk_level ?? null,
        p_risk_score: charge.outcome?.risk_score ?? null,
        p_outcome_reason: charge.outcome?.reason ?? null,
        p_charge_created_at: new Date(charge.created * 1000).toISOString(),
        p_source: 'backfill',
      }),
    });
    if (!res.ok) throw new Error(`could not store ${charge.id}: ${await res.text()}`);
    totals.written++;
  }
  if (!page.has_more) break;
  startingAfter = `&starting_after=${page.data.at(-1).id}`;
}
console.log(apply ? 'APPLIED' : 'DRY RUN (nothing written)', { days, ...totals });
