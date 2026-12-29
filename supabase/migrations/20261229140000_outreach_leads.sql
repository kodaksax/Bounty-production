-- Outreach leads and touches (demand reporting, 2026-12-29). DRAFT: not
-- applied anywhere. Test on staging before production; production only on
-- the owner's go, with the exact command shown first.
--
-- Why: poster outreach (Marketing's lead reports, guerilla posts, partner
-- conversations) is logged nowhere the database can see, so the weekly demand
-- report can't say which outreach produced a signup, a funded bounty or a
-- completed job. These two tables hold the outreach side; the outcome side is
-- read from profiles and bounties through outreach_leads.profile_id.
--
--   outreach_leads    one row per person, business or group we reach out to.
--   outreach_touches  one row per message, reply, call or meeting with a lead.
--                     Append-only by convention.
--   v_outreach_funnel per market and channel: leads, contacted, replied,
--                     signed up, posted a funded bounty, had one completed.
--
-- Privacy: a lead is named by first name or business name. contact_ref holds a
-- public handle or a business address, never a personal phone number or a home
-- address. message_summary is a one-line summary, never the message body.
--
-- external_ref is the row's id in the tool it was logged in (for example
-- 'attio:<entry id>' or 'desk:<lead id>'; a touch adds ':first' or ':reply').
-- It is unique so a repeated sync updates a row and never duplicates it. Rows
-- written by hand can leave it empty.
--
-- Access: service role only (Supabase SQL / MCP, scripts, edge functions).
-- No anon or authenticated grants; no client reads it. An admin screen would
-- need its own SECURITY DEFINER RPC in a later migration.
--
-- Nothing here moves money or changes a bounty, offer or person.
--
-- Apply order: standalone; no function deploy depends on it.
-- Rollback: supabase/rollbacks/production/20261229140000_outreach_leads.down.sql

BEGIN;

CREATE TABLE IF NOT EXISTS public.outreach_leads (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  external_ref     text        UNIQUE CHECK (external_ref IS NULL OR length(btrim(external_ref)) BETWEEN 1 AND 200),
  lead_kind        text        NOT NULL CHECK (lead_kind IN ('person','business','organization','group')),
  display_name     text        NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 120),
  market           text        NOT NULL CHECK (market IN ('dc','northern_virginia','maryland','baltimore','west_coast','online','other')),
  task_category    text        CHECK (task_category IS NULL OR length(task_category) <= 60),
  found_via        text        NOT NULL CHECK (found_via IN ('lead_report','nextdoor','reddit','facebook','craigslist','instagram','referral','partner','event','inbound','other')),
  lead_report_ref  text        CHECK (lead_report_ref IS NULL OR length(lead_report_ref) <= 200),
  contact_channel  text        CHECK (contact_channel IS NULL OR contact_channel IN ('email','instagram','facebook','nextdoor','reddit','craigslist','linkedin','in_person','other')),
  contact_ref      text        CHECK (contact_ref IS NULL OR length(contact_ref) <= 200),
  status           text        NOT NULL DEFAULT 'new'
                               CHECK (status IN ('new','contacted','replied','interested','signed_up','posted','not_interested','do_not_contact')),
  profile_id       uuid        REFERENCES public.profiles(id) ON DELETE SET NULL,
  campaign_id      text,
  owner            text        CHECK (owner IS NULL OR length(owner) <= 60),
  notes            text        CHECK (notes IS NULL OR length(notes) <= 1000),
  is_test          boolean     NOT NULL DEFAULT false
);

CREATE UNIQUE INDEX IF NOT EXISTS outreach_leads_profile_uidx
  ON public.outreach_leads (profile_id) WHERE profile_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS outreach_leads_market_status_idx
  ON public.outreach_leads (market, status);

CREATE TABLE IF NOT EXISTS public.outreach_touches (
  id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  lead_id          uuid        NOT NULL REFERENCES public.outreach_leads(id) ON DELETE CASCADE,
  external_ref     text        UNIQUE CHECK (external_ref IS NULL OR length(btrim(external_ref)) BETWEEN 1 AND 200),
  touched_at       timestamptz NOT NULL DEFAULT now(),
  direction        text        NOT NULL CHECK (direction IN ('outbound','inbound')),
  touch_kind       text        NOT NULL CHECK (touch_kind IN ('first_message','follow_up','reply','call','meeting','post_comment','other')),
  channel          text        NOT NULL CHECK (channel IN ('email','instagram','facebook','nextdoor','reddit','craigslist','linkedin','in_person','phone','other')),
  campaign_id      text,
  utm_content      text        CHECK (utm_content IS NULL OR length(utm_content) <= 200),
  approved_by      text        CHECK (approved_by IS NULL OR length(approved_by) <= 60),
  message_summary  text        CHECK (message_summary IS NULL OR length(message_summary) <= 280),
  outcome          text        CHECK (outcome IS NULL OR outcome IN ('no_reply','replied','interested','not_interested','asked_to_stop','signed_up','posted')),
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS outreach_touches_lead_idx
  ON public.outreach_touches (lead_id, touched_at);

CREATE OR REPLACE FUNCTION public.fn_outreach_leads_touch_updated_at()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_outreach_leads_updated_at ON public.outreach_leads;
CREATE TRIGGER trg_outreach_leads_updated_at
  BEFORE UPDATE ON public.outreach_leads
  FOR EACH ROW EXECUTE FUNCTION public.fn_outreach_leads_touch_updated_at();

ALTER TABLE public.outreach_leads   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.outreach_touches ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.outreach_leads   FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.outreach_touches FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_outreach_leads_touch_updated_at() FROM PUBLIC, anon, authenticated;

-- Counts only. Leaves out test leads and internal accounts. "posted" means a
-- funded (not for-honor), non-test, not-deleted bounty by the lead's account
-- created after the lead's first outbound touch.
CREATE OR REPLACE VIEW public.v_outreach_funnel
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

COMMENT ON TABLE public.outreach_leads IS
  'Poster outreach leads. Service role only. First name or business name; no personal phone or home address. See 20261229140000.';
COMMENT ON TABLE public.outreach_touches IS
  'One row per outreach message, reply, call or meeting. Append-only by convention. See 20261229140000.';
COMMENT ON VIEW public.v_outreach_funnel IS
  'Outreach funnel counts by market and channel; excludes test leads and internal accounts. See 20261229140000.';

COMMIT;
