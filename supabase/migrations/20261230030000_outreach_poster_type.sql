-- Poster type on outreach leads, and a funnel that shows which posters convert
-- (demand reporting, 2026-12-30). DRAFT: production only on the owner's go,
-- with the exact command shown first.
--
-- Why: the demand desk copies Attio's poster_pipeline into outreach_leads, but
-- the table only had lead_kind (person/business), so the reason we do outreach
-- at all, which kind of poster turns into a funded, completed job, could not
-- be answered. Attio already records the poster's segment, the expected
-- reward, the scorer's score and when the lead was found. Two more gaps:
--   * v_outreach_funnel.posted_funded_bounty counted any posted bounty, funded
--     or not.
--   * Attio only keeps the LAST touch date, so a lead messaged twice gets a
--     first-touch date after their first post, and the old "posted after the
--     first touch" rule then dropped the post.
--
-- What changes:
--   outreach_leads      + segment, est_reward, poster_score, found_at (all
--                         nullable; existing rows unchanged).
--   v_outreach_lead_outcomes  NEW, one row per non-test lead: contacted,
--                         replied, signed up, posted, funded, completed, paid.
--   v_outreach_funnel   same first eight columns (the desk reads them), now
--                         built on the view above; posted_funded_bounty now
--                         means funded. Adds posted_any_bounty and paid_out.
--   v_outreach_conversion NEW, the same funnel by segment, task category,
--                         where we found them, market and reward band.
--   analytics_export    outreach_leads_v gains the four columns;
--                         outreach_conversion_v exported for PostHog.
--
-- Rules the outcome view uses:
--   * Only linked leads (profile_id set by a person confirming the job) can
--     count as signed up, posted, funded, completed or paid.
--   * A bounty counts if it was created on or after the earlier of when the
--     lead was found and the first outbound touch (falling back to the
--     account's creation). found_at fixes the late-touch-date problem; an
--     existing poster's older jobs still don't count.
--   * Funded: a payment event on the bounty (escrow funded, captured, Checkout
--     completed, released), or a hunter hired and the job in progress or done
--     (with at_accept funding the poster pays when they hire).
--   * Paid out: payment.released or payment.record_released on the bounty.
--   * Test bounties, for-honor bounties, deleted bounties, test leads and
--     internal profiles are left out.
--
-- Access: unchanged. Service role only on public; posthog_reader on the two
-- analytics_export views. Nothing here moves money or changes a bounty,
-- offer or person.
--
-- Apply order: after 20261229150000_outreach_external_ref.sql and
-- 20261230014418_analytics_export_poster_demand_views.sql. Apply BEFORE the
-- demand desk's sync starts sending the new columns: the desk checks for
-- outreach_leads.segment and keeps Sync off until it exists.
-- Rollback: supabase/rollbacks/production/20261230030000_outreach_poster_type.down.sql

BEGIN;

ALTER TABLE public.outreach_leads
  ADD COLUMN IF NOT EXISTS segment text
    CHECK (segment IS NULL OR segment IN ('busy_professional','homeowner','property_manager','landlord','senior_family','small_business','other')),
  ADD COLUMN IF NOT EXISTS est_reward numeric(10,2)
    CHECK (est_reward IS NULL OR (est_reward >= 0 AND est_reward <= 100000)),
  ADD COLUMN IF NOT EXISTS poster_score smallint
    CHECK (poster_score IS NULL OR poster_score BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS found_at timestamptz;

COMMENT ON COLUMN public.outreach_leads.segment IS
  'Kind of poster, from Attio poster_pipeline.segment. See 20261230030000.';
COMMENT ON COLUMN public.outreach_leads.est_reward IS
  'Price the poster offered or we expect, in dollars. Not a charge.';
COMMENT ON COLUMN public.outreach_leads.found_at IS
  'When the lead was found (Attio "Added to list at", or when added on the desk). created_at is when it was first synced.';

CREATE OR REPLACE VIEW public.v_outreach_lead_outcomes
WITH (security_invoker = true) AS
WITH first_touch AS (
  SELECT lead_id, min(touched_at) AS first_outbound_at
  FROM public.outreach_touches
  WHERE direction = 'outbound'
  GROUP BY lead_id
), replied AS (
  SELECT DISTINCT lead_id FROM public.outreach_touches WHERE direction = 'inbound'
), jobs AS (
  SELECT l.id AS lead_id,
         b.status = 'completed' AS completed,
         (b.accepted_by IS NOT NULL AND b.status IN ('in_progress','completed'))
           OR EXISTS (SELECT 1 FROM public.bounty_events e
                      WHERE e.bounty_id = b.id
                        AND e.event_type IN ('payment.escrow_funded','payment.record_captured',
                                             'stripe.checkout.session.completed',
                                             'payment.released','payment.record_released')) AS funded,
         EXISTS (SELECT 1 FROM public.bounty_events e
                 WHERE e.bounty_id = b.id
                   AND e.event_type IN ('payment.released','payment.record_released')) AS paid_out,
         b.amount
  FROM public.outreach_leads l
  JOIN public.profiles p ON p.id = l.profile_id
  LEFT JOIN first_touch f ON f.lead_id = l.id
  JOIN public.bounties b
    ON b.poster_id = l.profile_id
   AND b.created_at >= coalesce(least(l.found_at, f.first_outbound_at), p.created_at)
   AND NOT coalesce(b.is_test, false)
   AND NOT coalesce(b.is_for_honor, false)
   AND b.deleted_at IS NULL
), per_lead AS (
  SELECT lead_id,
         true                AS posted,
         bool_or(funded)     AS funded,
         bool_or(completed)  AS completed,
         bool_or(paid_out)   AS paid_out,
         coalesce(sum(amount) FILTER (WHERE completed), 0) AS completed_value
  FROM jobs
  GROUP BY lead_id
)
SELECT l.id AS lead_id,
       l.market,
       coalesce(l.contact_channel, 'unknown') AS channel,
       l.found_via,
       l.lead_kind,
       coalesce(l.segment, 'unknown')         AS segment,
       coalesce(l.task_category, 'unknown')   AS task_category,
       CASE WHEN l.est_reward IS NULL THEN 'unknown'
            WHEN l.est_reward < 40  THEN 'under_40'
            WHEN l.est_reward < 80  THEN '40_to_79'
            WHEN l.est_reward < 150 THEN '80_to_149'
            ELSE '150_plus' END             AS reward_band,
       l.status,
       f.lead_id IS NOT NULL                  AS contacted,
       r.lead_id IS NOT NULL                  AS replied,
       l.profile_id IS NOT NULL               AS signed_up,
       coalesce(o.posted, false)              AS posted,
       coalesce(o.funded, false)              AS funded,
       coalesce(o.completed, false)           AS completed,
       coalesce(o.paid_out, false)            AS paid_out,
       coalesce(o.completed_value, 0)         AS completed_value
FROM public.outreach_leads l
LEFT JOIN first_touch f ON f.lead_id = l.id
LEFT JOIN replied r     ON r.lead_id = l.id
LEFT JOIN per_lead o    ON o.lead_id = l.id
LEFT JOIN public.profiles p ON p.id = l.profile_id
WHERE NOT l.is_test
  AND NOT coalesce(p.is_internal, false);

-- Same first eight columns, same order and types, so the desk keeps working.
CREATE OR REPLACE VIEW public.v_outreach_funnel
WITH (security_invoker = true) AS
SELECT market,
       channel,
       count(*)                            AS leads,
       count(*) FILTER (WHERE contacted)   AS contacted,
       count(*) FILTER (WHERE replied)     AS replied,
       count(*) FILTER (WHERE signed_up)   AS signed_up,
       count(*) FILTER (WHERE funded)      AS posted_funded_bounty,
       count(*) FILTER (WHERE completed)   AS had_bounty_completed,
       count(*) FILTER (WHERE posted)      AS posted_any_bounty,
       count(*) FILTER (WHERE paid_out)    AS paid_out
FROM public.v_outreach_lead_outcomes
GROUP BY market, channel;

CREATE OR REPLACE VIEW public.v_outreach_conversion
WITH (security_invoker = true) AS
SELECT segment,
       task_category,
       found_via,
       market,
       reward_band,
       count(*)                            AS leads,
       count(*) FILTER (WHERE contacted)   AS contacted,
       count(*) FILTER (WHERE replied)     AS replied,
       count(*) FILTER (WHERE signed_up)   AS signed_up,
       count(*) FILTER (WHERE posted)      AS posted,
       count(*) FILTER (WHERE funded)      AS funded,
       count(*) FILTER (WHERE completed)   AS completed,
       count(*) FILTER (WHERE paid_out)    AS paid_out,
       sum(completed_value)                AS completed_value
FROM public.v_outreach_lead_outcomes
GROUP BY segment, task_category, found_via, market, reward_band;

REVOKE ALL ON public.v_outreach_lead_outcomes FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.v_outreach_funnel        FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.v_outreach_conversion    FROM PUBLIC, anon, authenticated;

-- PostHog copies. outreach_leads_v keeps its columns in order and adds the
-- new ones at the end. outreach_conversion_v is a copy of
-- v_outreach_lead_outcomes, not a select from it: that view is
-- security_invoker, so reading it through an export view would check
-- posthog_reader against the base tables and fail. KEEP THE TWO IN STEP.
CREATE OR REPLACE VIEW analytics_export.outreach_leads_v
WITH (security_invoker = false) AS
SELECT id, created_at, updated_at, lead_kind, market, task_category, found_via,
       contact_channel, status, profile_id, campaign_id, owner, is_test,
       segment, est_reward, poster_score, found_at
FROM public.outreach_leads;

CREATE OR REPLACE VIEW analytics_export.outreach_conversion_v
WITH (security_invoker = false) AS
WITH first_touch AS (
  SELECT lead_id, min(touched_at) AS first_outbound_at
  FROM public.outreach_touches
  WHERE direction = 'outbound'
  GROUP BY lead_id
), replied AS (
  SELECT DISTINCT lead_id FROM public.outreach_touches WHERE direction = 'inbound'
), jobs AS (
  SELECT l.id AS lead_id,
         b.status = 'completed' AS completed,
         (b.accepted_by IS NOT NULL AND b.status IN ('in_progress','completed'))
           OR EXISTS (SELECT 1 FROM public.bounty_events e
                      WHERE e.bounty_id = b.id
                        AND e.event_type IN ('payment.escrow_funded','payment.record_captured',
                                             'stripe.checkout.session.completed',
                                             'payment.released','payment.record_released')) AS funded,
         EXISTS (SELECT 1 FROM public.bounty_events e
                 WHERE e.bounty_id = b.id
                   AND e.event_type IN ('payment.released','payment.record_released')) AS paid_out,
         b.amount
  FROM public.outreach_leads l
  JOIN public.profiles p ON p.id = l.profile_id
  LEFT JOIN first_touch f ON f.lead_id = l.id
  JOIN public.bounties b
    ON b.poster_id = l.profile_id
   AND b.created_at >= coalesce(least(l.found_at, f.first_outbound_at), p.created_at)
   AND NOT coalesce(b.is_test, false)
   AND NOT coalesce(b.is_for_honor, false)
   AND b.deleted_at IS NULL
), per_lead AS (
  SELECT lead_id,
         true                AS posted,
         bool_or(funded)     AS funded,
         bool_or(completed)  AS completed,
         bool_or(paid_out)   AS paid_out,
         coalesce(sum(amount) FILTER (WHERE completed), 0) AS completed_value
  FROM jobs
  GROUP BY lead_id
)
SELECT l.id AS lead_id,
       l.market,
       coalesce(l.contact_channel, 'unknown') AS channel,
       l.found_via,
       l.lead_kind,
       coalesce(l.segment, 'unknown')         AS segment,
       coalesce(l.task_category, 'unknown')   AS task_category,
       CASE WHEN l.est_reward IS NULL THEN 'unknown'
            WHEN l.est_reward < 40  THEN 'under_40'
            WHEN l.est_reward < 80  THEN '40_to_79'
            WHEN l.est_reward < 150 THEN '80_to_149'
            ELSE '150_plus' END             AS reward_band,
       l.status,
       f.lead_id IS NOT NULL                  AS contacted,
       r.lead_id IS NOT NULL                  AS replied,
       l.profile_id IS NOT NULL               AS signed_up,
       coalesce(o.posted, false)              AS posted,
       coalesce(o.funded, false)              AS funded,
       coalesce(o.completed, false)           AS completed,
       coalesce(o.paid_out, false)            AS paid_out,
       coalesce(o.completed_value, 0)         AS completed_value
FROM public.outreach_leads l
LEFT JOIN first_touch f ON f.lead_id = l.id
LEFT JOIN replied r     ON r.lead_id = l.id
LEFT JOIN per_lead o    ON o.lead_id = l.id
LEFT JOIN public.profiles p ON p.id = l.profile_id
WHERE NOT l.is_test
  AND NOT coalesce(p.is_internal, false);

ALTER VIEW analytics_export.outreach_conversion_v OWNER TO postgres;
REVOKE ALL ON analytics_export.outreach_conversion_v FROM PUBLIC, anon, authenticated;
GRANT SELECT ON analytics_export.outreach_leads_v, analytics_export.outreach_conversion_v TO posthog_reader;

COMMIT;
