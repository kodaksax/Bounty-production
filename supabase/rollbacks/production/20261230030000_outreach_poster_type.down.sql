-- Rollback for 20261230030000_outreach_poster_type.sql. Puts v_outreach_funnel
-- and analytics_export.outreach_leads_v back as they were, drops the two new
-- views and the four new columns. Leads and touches stay. Remove
-- outreach_conversion_v from PostHog's Supabase source first.
BEGIN;

DROP VIEW IF EXISTS analytics_export.outreach_conversion_v;
DROP VIEW IF EXISTS public.v_outreach_conversion;

-- Views can't drop columns with CREATE OR REPLACE, so recreate.
DROP VIEW IF EXISTS public.v_outreach_funnel;
DROP VIEW IF EXISTS public.v_outreach_lead_outcomes;

CREATE VIEW public.v_outreach_funnel
WITH (security_invoker = true) AS
WITH first_touch AS (
  SELECT lead_id, min(touched_at) AS first_outbound_at
  FROM public.outreach_touches
  WHERE direction = 'outbound'
  GROUP BY lead_id
), replied AS (
  SELECT DISTINCT lead_id FROM public.outreach_touches WHERE direction = 'inbound'
), outcomes AS (
  SELECT l.id AS lead_id,
         bool_or(b.id IS NOT NULL) AS posted,
         bool_or(b.status = 'completed') AS completed
  FROM public.outreach_leads l
  JOIN first_touch f ON f.lead_id = l.id
  LEFT JOIN public.bounties b
    ON b.poster_id = l.profile_id
   AND b.created_at >= f.first_outbound_at
   AND NOT coalesce(b.is_test, false)
   AND NOT coalesce(b.is_for_honor, false)
   AND b.deleted_at IS NULL
  WHERE l.profile_id IS NOT NULL
  GROUP BY l.id
)
SELECT l.market,
       coalesce(l.contact_channel, 'unknown') AS channel,
       count(*)                                        AS leads,
       count(f.lead_id)                                AS contacted,
       count(r.lead_id)                                AS replied,
       count(*) FILTER (WHERE l.profile_id IS NOT NULL) AS signed_up,
       count(*) FILTER (WHERE o.posted)                 AS posted_funded_bounty,
       count(*) FILTER (WHERE o.completed)              AS had_bounty_completed
FROM public.outreach_leads l
LEFT JOIN first_touch f ON f.lead_id = l.id
LEFT JOIN replied r     ON r.lead_id = l.id
LEFT JOIN outcomes o    ON o.lead_id = l.id
LEFT JOIN public.profiles p ON p.id = l.profile_id
WHERE NOT l.is_test
  AND NOT coalesce(p.is_internal, false)
GROUP BY 1, 2;
REVOKE ALL ON public.v_outreach_funnel FROM PUBLIC, anon, authenticated;

DROP VIEW IF EXISTS analytics_export.outreach_leads_v;
CREATE VIEW analytics_export.outreach_leads_v
WITH (security_invoker = false) AS
SELECT id, created_at, updated_at, lead_kind, market, task_category, found_via,
       contact_channel, status, profile_id, campaign_id, owner, is_test
FROM public.outreach_leads;
REVOKE ALL ON analytics_export.outreach_leads_v FROM PUBLIC, anon, authenticated;
GRANT SELECT ON analytics_export.outreach_leads_v TO posthog_reader;

ALTER TABLE public.outreach_leads
  DROP COLUMN IF EXISTS found_at,
  DROP COLUMN IF EXISTS poster_score,
  DROP COLUMN IF EXISTS est_reward,
  DROP COLUMN IF EXISTS segment;

DELETE FROM supabase_migrations.schema_migrations WHERE version = '20261230030000';
COMMIT;
