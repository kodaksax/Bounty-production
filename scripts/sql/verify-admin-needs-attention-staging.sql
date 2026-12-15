-- STAGING ONLY. Acceptance check for admin_needs_attention() and the snooze
-- (migrations 20261210140000 / 20261210140100, Admin Operations Audit OPS-01).
--
-- Seeds disposable rows inside ONE transaction, asserts, and rolls back. No
-- Stripe call is made: the "captured v2 payment" is a bounty_payments row.
-- Every check RAISEs on failure, so an aborted run means a failed check, and
-- nothing is committed either way (there is no COMMIT in this file).
--
-- Run as postgres (SQL editor, or psql against the staging pooler):
--   psql "$STAGING_POOLER_URL" -v ON_ERROR_STOP=1 -f scripts/sql/verify-admin-needs-attention-staging.sql
--
-- Seeds:
--   B2  open job, 2 unopened offers 60h old (close in 12h) + 1 offer 10h old (not due)
--   B2  the same on an is_test job: only with p_class 'internal' / 'all'
--   B4  helper hired 10 days ago, last real message 8 days ago, plus the system
--       "Applied to this bounty." line the app writes in the helper's name today
--   B1  cancelled job with a captured v2 payment, cancelled 5 days ago
-- Negative controls: a non-admin gets 42501; anon has no EXECUTE.

BEGIN;

CREATE TEMP TABLE seed_ids (k text PRIMARY KEY, id uuid) ON COMMIT DROP;

-- An external poster, three external helpers, an admin and a non-admin.
INSERT INTO seed_ids
SELECT 'poster', p.id FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE NOT COALESCE(p.is_internal, false) AND p.deleted_at IS NULL
   AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
 ORDER BY p.created_at DESC LIMIT 1;
INSERT INTO seed_ids
SELECT 'h' || row_number() OVER (ORDER BY p.created_at DESC), p.id
  FROM public.profiles p JOIN auth.users u ON u.id = p.id
 WHERE NOT COALESCE(p.is_internal, false) AND p.deleted_at IS NULL
   AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
   AND p.id <> (SELECT id FROM seed_ids WHERE k = 'poster')
 ORDER BY p.created_at DESC LIMIT 3;
INSERT INTO seed_ids
SELECT 'admin', u.id FROM auth.users u WHERE u.raw_app_meta_data->>'role' = 'admin' ORDER BY u.created_at LIMIT 1;
INSERT INTO seed_ids VALUES
  ('b2', gen_random_uuid()), ('b2_test', gen_random_uuid()), ('b4', gen_random_uuid()), ('b1', gen_random_uuid());
GRANT SELECT ON seed_ids TO authenticated;

DO $$
BEGIN
  IF (SELECT count(*) FROM seed_ids WHERE k IN ('poster', 'h1', 'h2', 'h3', 'admin')) <> 5 THEN
    RAISE EXCEPTION 'SETUP: need an external poster, 3 external helpers and an admin on staging';
  END IF;
END $$;

-- B2
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test)
SELECT (SELECT id FROM seed_ids WHERE k = 'b2'), p.id, p.id, 'VERIFY B2', 'verify', 40, 'open', now() - interval '3 days', false
  FROM seed_ids p WHERE p.k = 'poster';
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b2'), (SELECT id FROM seed_ids WHERE k = 'poster'), h.id, 'pending',
       now() - CASE h.k WHEN 'h3' THEN interval '10 hours' ELSE interval '60 hours' END
  FROM seed_ids h WHERE h.k IN ('h1', 'h2', 'h3');

-- B2 on an is_test job
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test)
SELECT (SELECT id FROM seed_ids WHERE k = 'b2_test'), p.id, p.id, 'VERIFY B2 is_test', 'verify', 15, 'open', now() - interval '3 days', true
  FROM seed_ids p WHERE p.k = 'poster';
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b2_test'), (SELECT id FROM seed_ids WHERE k = 'poster'),
       (SELECT id FROM seed_ids WHERE k = 'h1'), 'pending', now() - interval '66 hours';

-- B4. The funding guard refuses a hire without escrow; this seed skips
-- triggers for the one hire UPDATE rather than write an escrow row.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test)
SELECT (SELECT id FROM seed_ids WHERE k = 'b4'), p.id, p.id, 'VERIFY B4', 'verify', 30, 'open', now() - interval '12 days', false
  FROM seed_ids p WHERE p.k = 'poster';
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at, accepted_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b4'), (SELECT id FROM seed_ids WHERE k = 'poster'), (SELECT id FROM seed_ids WHERE k = 'h2'),
       'accepted', now() - interval '11 days', (now() - interval '10 days') AT TIME ZONE 'UTC';
SET LOCAL session_replication_role = replica;
UPDATE public.bounties SET status = 'in_progress', accepted_by = (SELECT id FROM seed_ids WHERE k = 'h2')
 WHERE id = (SELECT id FROM seed_ids WHERE k = 'b4');
SET LOCAL session_replication_role = origin;
WITH cv AS (
  INSERT INTO public.conversations (id, is_group, bounty_id, created_by, created_at)
  SELECT gen_random_uuid(), false, (SELECT id FROM seed_ids WHERE k = 'b4'), (SELECT id FROM seed_ids WHERE k = 'poster'), now() - interval '10 days'
  RETURNING id)
INSERT INTO public.messages (conversation_id, sender_id, text, created_at)
SELECT cv.id, (SELECT id FROM seed_ids WHERE k = 'h2'), 'on my way', now() - interval '8 days' FROM cv;

-- B1
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, payment_architecture_version)
SELECT (SELECT id FROM seed_ids WHERE k = 'b1'), p.id, p.id, 'VERIFY B1', 'verify', 25, 'open', now() - interval '9 days', false, 2
  FROM seed_ids p WHERE p.k = 'poster';
INSERT INTO public.bounty_payments (bounty_id, poster_id, stripe_payment_intent_id, amount, status, capture_method, created_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b1'), (SELECT id FROM seed_ids WHERE k = 'poster'),
       'pi_verify_' || substr(md5(random()::text), 1, 12), 25, 'captured', 'automatic', now() - interval '9 days';
UPDATE public.bounties SET status = 'cancelled' WHERE id = (SELECT id FROM seed_ids WHERE k = 'b1');
SET LOCAL session_replication_role = replica;  -- bounty_events is append-only
UPDATE public.bounty_events SET occurred_at = now() - interval '5 days'
 WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b1') AND event_type = 'bounty.cancelled';
SET LOCAL session_replication_role = origin;

-- ── As the admin ───────────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims',
  json_build_object('sub', (SELECT id FROM seed_ids WHERE k = 'admin'), 'role', 'authenticated', 'aal', 'aal2',
                    'app_metadata', json_build_object('role', 'admin'))::text, true);
SET LOCAL ROLE authenticated;

CREATE TEMP TABLE ext ON COMMIT DROP AS SELECT * FROM public.admin_needs_attention();
CREATE TEMP TABLE intl ON COMMIT DROP AS SELECT * FROM public.admin_needs_attention('internal');

DO $$
DECLARE r record;
BEGIN
  SELECT * INTO r FROM ext WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b2');
  IF r IS NULL OR r.bucket <> 'B2' OR r.item_count <> 2 OR abs(r.age_hours - 60) > 0.2
     OR abs(extract(epoch FROM r.due_at - now()) / 3600 - 12) > 0.2 OR r.waiting_on <> 'poster' THEN
    RAISE EXCEPTION 'FAIL B2: %', row_to_json(r);
  END IF;

  SELECT * INTO r FROM ext WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b4');
  IF r IS NULL OR r.bucket <> 'B4' OR abs(r.age_hours - 192) > 0.2 OR r.waiting_on <> 'helper'
     OR r.user_id <> (SELECT id FROM seed_ids WHERE k = 'h2') THEN
    RAISE EXCEPTION 'FAIL B4: %', row_to_json(r);
  END IF;

  SELECT * INTO r FROM ext WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b1');
  IF r IS NULL OR r.bucket <> 'B1' OR r.amount <> 25 OR abs(r.age_hours - 120) > 0.2 OR r.waiting_on <> 'admin' THEN
    RAISE EXCEPTION 'FAIL B1: %', row_to_json(r);
  END IF;

  IF EXISTS (SELECT 1 FROM ext WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b2_test')) THEN
    RAISE EXCEPTION 'FAIL is_test job shown under external';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM intl WHERE bucket = 'B2' AND bounty_id = (SELECT id FROM seed_ids WHERE k = 'b2_test')) THEN
    RAISE EXCEPTION 'FAIL is_test job missing under internal';
  END IF;
  IF EXISTS (SELECT 1 FROM intl WHERE bounty_id IN (SELECT id FROM seed_ids WHERE k IN ('b1', 'b2', 'b4'))) THEN
    RAISE EXCEPTION 'FAIL external job shown under internal';
  END IF;

  IF (SELECT count(*) FROM ext WHERE row_kind = 'item' AND snoozed_until IS NULL)
     <> (SELECT sum(n) FROM (SELECT count(*) n FROM ext WHERE row_kind = 'item' AND snoozed_until IS NULL GROUP BY bucket) b) THEN
    RAISE EXCEPTION 'FAIL inbox count <> sum of bucket rows';
  END IF;

  IF EXISTS (SELECT 1 FROM ext WHERE row_kind = 'source' AND NOT source_ok) THEN
    RAISE EXCEPTION 'FAIL a source failed: %', (SELECT string_agg(source || ': ' || source_error, '; ') FROM ext WHERE row_kind = 'source' AND NOT source_ok);
  END IF;
  IF (SELECT count(*) FROM ext WHERE row_kind = 'source') <> 15 THEN
    RAISE EXCEPTION 'FAIL expected 15 source rows';
  END IF;

  -- Snooze: hidden from the count, kept with its note, logged.
  PERFORM public.admin_snooze_attention_item('B4:' || (SELECT id FROM seed_ids WHERE k = 'b4'), 'verify snooze');
  SELECT * INTO r FROM public.admin_needs_attention() WHERE bounty_id = (SELECT id FROM seed_ids WHERE k = 'b4');
  IF r.snoozed_until IS NULL OR abs(extract(epoch FROM r.snoozed_until - now()) / 3600 - 24) > 0.1 OR r.snooze_note <> 'verify snooze' THEN
    RAISE EXCEPTION 'FAIL snooze: %', row_to_json(r);
  END IF;

  RAISE NOTICE 'PASS admin checks';
END $$;

RESET ROLE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.admin_action_log
                  WHERE action_type = 'attention_snoozed' AND reason = 'verify snooze'
                    AND target_bounty_id = (SELECT id FROM seed_ids WHERE k = 'b4')) THEN
    RAISE EXCEPTION 'FAIL snooze not logged';
  END IF;
  IF has_function_privilege('anon', 'public.admin_needs_attention(text)', 'EXECUTE')
     OR has_function_privilege('anon', 'public.admin_snooze_attention_item(text,text,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL anon can EXECUTE';
  END IF;
  RAISE NOTICE 'PASS snooze log + anon grants';
END $$;

-- ── Negative controls ──────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims',
  json_build_object('sub', (SELECT id FROM seed_ids WHERE k = 'poster'), 'role', 'authenticated')::text, true);
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM public.admin_needs_attention();
    RAISE EXCEPTION 'FAIL non-admin read the inbox';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.admin_snooze_attention_item('B10:reports', 'x');
    RAISE EXCEPTION 'FAIL non-admin snoozed';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'PASS non-admin gets 42501';
END $$;

RESET ROLE;
SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM public.admin_needs_attention();
    RAISE EXCEPTION 'FAIL anon read the inbox';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  RAISE NOTICE 'PASS anon refused';
END $$;

ROLLBACK;
