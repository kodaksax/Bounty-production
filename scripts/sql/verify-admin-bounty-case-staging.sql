-- STAGING ONLY. Acceptance check for the admin bounty case file:
--   20261211120000_bounty_event_real_actor      (OPS-07)
--   20261211120100_admin_bounty_case            (OPS-09, OPS-13, deleted jobs)
--   20261211120200_admin_bounty_communications  (OPS-04, COM-02)
--
-- Seeds disposable rows inside ONE transaction, asserts, and ROLLS BACK (there
-- is no COMMIT in this file). No Stripe call is made; the "authorized v2
-- payment" is a bounty_payments row. Every check RAISEs on failure and prints
-- a PASS notice on success.
--
-- Run as postgres against the staging pooler:
--   psql "$STAGING_POOLER_URL" -v ON_ERROR_STOP=1 -f scripts/sql/verify-admin-bounty-case-staging.sql
--
-- Callers are simulated the way PostgREST does it: SET LOCAL ROLE plus
-- request.jwt.claims. is_admin() checks the claim AND auth.users.

BEGIN;

CREATE TEMP TABLE seed_ids (k text PRIMARY KEY, id uuid) ON COMMIT DROP;
CREATE TEMP TABLE results (k text PRIMARY KEY, v jsonb, err text) ON COMMIT DROP;
GRANT SELECT ON seed_ids TO authenticated, anon;
GRANT SELECT, INSERT ON results TO authenticated, anon;

-- People: an external poster, three external helpers, a non-admin, the admin,
-- and an external poster who has been away 30+ days (for the sweep).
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
 ORDER BY p.created_at DESC LIMIT 4;
INSERT INTO seed_ids
SELECT 'admin', u.id FROM auth.users u
 WHERE u.raw_app_meta_data->>'role' = 'admin' AND u.deleted_at IS NULL ORDER BY u.created_at LIMIT 1;
INSERT INTO seed_ids
SELECT 'absent', a.id FROM (
  SELECT p.id, GREATEST(COALESCE(p.last_session_at, '-infinity'), COALESCE(u.last_sign_in_at, '-infinity'),
           COALESCE((SELECT max(m.created_at) FROM public.messages m WHERE m.sender_id = p.id), '-infinity'),
           COALESCE((SELECT max(b.created_at) FROM public.bounties b WHERE b.poster_id = p.id), '-infinity'),
           COALESCE((SELECT max(GREATEST(COALESCE(q.accepted_at AT TIME ZONE 'UTC', '-infinity'),
                                         COALESCE(q.poster_interacted_at, '-infinity')))
                       FROM public.bounty_requests q WHERE q.poster_id = p.id), '-infinity')) AS last_active
    FROM public.profiles p JOIN auth.users u ON u.id = p.id
   WHERE NOT COALESCE(p.is_internal, false) AND p.deleted_at IS NULL
     AND COALESCE(u.raw_app_meta_data->>'role', '') <> 'admin'
     AND p.id NOT IN (SELECT id FROM seed_ids)) a
 WHERE a.last_active < now() - interval '30 days'
 ORDER BY a.id LIMIT 1;
INSERT INTO seed_ids VALUES
  ('b_choose', gen_random_uuid()), ('b_status', gen_random_uuid()), ('b_held', gen_random_uuid()),
  ('b_comm', gen_random_uuid()), ('b_del', gen_random_uuid()), ('b_unattr', gen_random_uuid()),
  ('b_sweep', gen_random_uuid());

DO $$
BEGIN
  IF (SELECT count(*) FROM seed_ids WHERE k IN ('poster', 'h1', 'h2', 'h3', 'h4', 'admin', 'absent')) <> 7 THEN
    RAISE EXCEPTION 'SETUP: need an external poster, 4 external helpers, an absent poster and an admin on staging';
  END IF;
END $$;

-- ── Seeds ─────────────────────────────────────────────────────────────────
-- b_choose: open, pays at hire, 3 offers 100h old the poster never opened.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_choose'), p.id, p.id, 'VERIFY choose', 'verify case file', 40, 'open',
       now() - interval '5 days', false, 'at_accept'
  FROM seed_ids p WHERE p.k = 'poster';
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at, distance_mi)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_choose'), (SELECT id FROM seed_ids WHERE k = 'poster'), h.id,
       'pending', now() - interval '100 hours', 3
  FROM seed_ids h WHERE h.k IN ('h1', 'h2', 'h3');

-- b_status: open, nothing held -> the admin can archive it.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_status'), p.id, p.id, 'VERIFY status', 'verify case file', 20, 'open',
       now() - interval '2 days', false, 'at_accept'
  FROM seed_ids p WHERE p.k = 'poster';

-- b_held: open with an authorized v2 payment -> 55000 on cancel.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, payment_architecture_version)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_held'), p.id, p.id, 'VERIFY held', 'verify case file', 25, 'open',
       now() - interval '2 days', false, 2
  FROM seed_ids p WHERE p.k = 'poster';
INSERT INTO public.bounty_payments (bounty_id, poster_id, stripe_payment_intent_id, amount, status, capture_method, created_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_held'), (SELECT id FROM seed_ids WHERE k = 'poster'),
       'pi_verify_case_' || substr(md5(random()::text), 1, 12), 25, 'authorized', 'manual', now() - interval '1 day';

-- b_comm: hired 3 days ago; the helper wrote 1h ago; secrets in every text field.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_comm'), p.id, p.id, 'VERIFY comm', 'verify case file', 30, 'open',
       now() - interval '4 days', false, 'at_accept'
  FROM seed_ids p WHERE p.k = 'poster';
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at, accepted_at, poster_interacted_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_comm'), (SELECT id FROM seed_ids WHERE k = 'poster'), (SELECT id FROM seed_ids WHERE k = 'h4'),
       'accepted', now() - interval '3 days 2 hours', (now() - interval '3 days') AT TIME ZONE 'UTC', now() - interval '3 days 1 hour';
SET LOCAL session_replication_role = replica;  -- the funding guard refuses a hire without escrow
UPDATE public.bounties SET status = 'in_progress', accepted_by = (SELECT id FROM seed_ids WHERE k = 'h4')
 WHERE id = (SELECT id FROM seed_ids WHERE k = 'b_comm');
SET LOCAL session_replication_role = origin;
WITH cv AS (
  INSERT INTO public.conversations (id, is_group, bounty_id, created_by, created_at)
  SELECT gen_random_uuid(), false, (SELECT id FROM seed_ids WHERE k = 'b_comm'), (SELECT id FROM seed_ids WHERE k = 'poster'),
         now() - interval '3 days'
  RETURNING id)
INSERT INTO public.messages (conversation_id, sender_id, text, created_at, message_type)
SELECT cv.id, x.sender, x.txt, x.at, x.mt::message_type FROM cv, (VALUES
  ((SELECT id FROM seed_ids WHERE k = 'poster'), 'Welcome! You''ve been selected for: VERIFY comm', now() - interval '3 days', 'text'),
  ((SELECT id FROM seed_ids WHERE k = 'poster'), 'SECRET-POSTER-TEXT-7731', now() - interval '2 days', 'text'),
  ((SELECT id FROM seed_ids WHERE k = 'h4'), 'SECRET-HELPER-TEXT-7731', now() - interval '1 hour', 'text'),
  ((SELECT id FROM seed_ids WHERE k = 'h4'), 'Applied to this bounty.', now() - interval '3 days 2 hours', 'system')
) AS x(sender, txt, at, mt);
INSERT INTO public.notifications (user_id, type, title, body, data)
SELECT (SELECT id FROM seed_ids WHERE k = 'poster'), 'message', 'SECRET-NOTIF-TITLE-7731', 'SECRET-NOTIF-BODY-7731',
       jsonb_build_object('type', 'message', 'bountyId', (SELECT id FROM seed_ids WHERE k = 'b_comm'));
INSERT INTO public.notifications_outbox (recipients, title, body, data, bounty_id, status)
SELECT jsonb_build_array((SELECT id FROM seed_ids WHERE k = 'h4')), 'SECRET-OUTBOX-TITLE-7731', 'SECRET-OUTBOX-BODY-7731',
       jsonb_build_object('type', 'verify_case'), (SELECT id FROM seed_ids WHERE k = 'b_comm')::text, 'pending';

-- b_del: posted, then hard-deleted.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_del'), p.id, p.id, 'VERIFY deleted job', 'verify case file', 15, 'open',
       now() - interval '1 day', false, 'at_accept'
  FROM seed_ids p WHERE p.k = 'poster';
DELETE FROM public.bounties WHERE id = (SELECT id FROM seed_ids WHERE k = 'b_del');

-- b_unattr: changed by a service-role path with no actor set.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_unattr'), p.id, p.id, 'VERIFY unattributed', 'verify case file', 10, 'open',
       now() - interval '1 day', false, 'at_accept'
  FROM seed_ids p WHERE p.k = 'poster';

-- b_sweep: an absent poster's open job with one old pending offer.
INSERT INTO public.bounties (id, user_id, poster_id, title, description, amount, status, created_at, is_test, funding_mode)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_sweep'), p.id, p.id, 'VERIFY sweep', 'verify case file', 12, 'open',
       now() - interval '40 days', false, 'at_accept'
  FROM seed_ids p WHERE p.k = 'absent';
INSERT INTO public.bounty_requests (bounty_id, poster_id, hunter_id, status, created_at)
SELECT (SELECT id FROM seed_ids WHERE k = 'b_sweep'), (SELECT id FROM seed_ids WHERE k = 'absent'),
       (SELECT id FROM seed_ids WHERE k = 'h1'), 'pending', now() - interval '35 days';

-- ── As the admin ──────────────────────────────────────────────────────────
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', (SELECT id FROM seed_ids WHERE k = 'admin'), 'role', 'authenticated', 'aal', 'aal2',
  'app_metadata', jsonb_build_object('role', 'admin'))::text, true);
SET LOCAL ROLE authenticated;

DO $$
DECLARE v jsonb;
BEGIN
  INSERT INTO results VALUES ('choose', public.admin_bounty_case((SELECT id FROM seed_ids WHERE k = 'b_choose')), NULL);
  INSERT INTO results VALUES ('comm_case', public.admin_bounty_case((SELECT id FROM seed_ids WHERE k = 'b_comm')), NULL);
  INSERT INTO results VALUES ('comm', public.admin_bounty_communications((SELECT id FROM seed_ids WHERE k = 'b_comm')), NULL);
  INSERT INTO results VALUES ('del', public.admin_bounty_case((SELECT id FROM seed_ids WHERE k = 'b_del')), NULL);
  INSERT INTO results VALUES ('nothing', public.admin_bounty_case(gen_random_uuid()), NULL);
  INSERT INTO results VALUES ('held_case', public.admin_bounty_case((SELECT id FROM seed_ids WHERE k = 'b_held')), NULL);

  PERFORM public.admin_set_bounty_status((SELECT id FROM seed_ids WHERE k = 'b_status'), 'archived', 'verify OPS-07');
  INSERT INTO results VALUES ('actor_after_status', to_jsonb(COALESCE(current_setting('app.actor', true), '')), NULL);
  -- Idempotent no-op stays a no-op (no second event).
  PERFORM public.admin_set_bounty_status((SELECT id FROM seed_ids WHERE k = 'b_status'), 'archived', 'verify OPS-07 again');

  BEGIN
    PERFORM public.admin_set_bounty_status((SELECT id FROM seed_ids WHERE k = 'b_held'), 'cancelled', 'verify 55000');
    INSERT INTO results VALUES ('held_cancel', NULL, 'NO ERROR');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO results VALUES ('held_cancel', NULL, SQLSTATE || ' ' || SQLERRM);
  END;
END $$;

RESET ROLE;

-- Still the admin's claims; postgres only so every row is visible to the loop
-- (is_admin() reads the claims and auth.users, not the role).
-- Every staging bounty that has chat: no message text may come back.
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT DISTINCT c.bounty_id FROM public.conversations c
            WHERE c.bounty_id IS NOT NULL ORDER BY 1 LIMIT 60 LOOP
    INSERT INTO results VALUES ('sweep_comm:' || r.bounty_id, public.admin_bounty_communications(r.bounty_id), NULL)
    ON CONFLICT DO NOTHING;
  END LOOP;
END $$;

-- Stage across every staging bounty (sanity; printed below).
CREATE TEMP TABLE stage_all ON COMMIT DROP AS
SELECT b.id, (public.admin_bounty_case(b.id)) -> 'stage' AS stage FROM public.bounties b;


-- ── As a non-admin, then anon: both RPCs refused ─────────────────────────
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', (SELECT id FROM seed_ids WHERE k = 'h1'), 'role', 'authenticated',
  'app_metadata', jsonb_build_object('role', 'admin'))::text, true);  -- forged claim, no auth.users role
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  BEGIN
    PERFORM public.admin_bounty_case((SELECT id FROM seed_ids WHERE k = 'b_choose'));
    INSERT INTO results VALUES ('nonadmin_case', NULL, 'NO ERROR');
  EXCEPTION WHEN OTHERS THEN INSERT INTO results VALUES ('nonadmin_case', NULL, SQLSTATE || ' ' || SQLERRM); END;
  BEGIN
    PERFORM public.admin_bounty_communications((SELECT id FROM seed_ids WHERE k = 'b_comm'));
    INSERT INTO results VALUES ('nonadmin_comm', NULL, 'NO ERROR');
  EXCEPTION WHEN OTHERS THEN INSERT INTO results VALUES ('nonadmin_comm', NULL, SQLSTATE || ' ' || SQLERRM); END;
  BEGIN
    PERFORM public.admin_set_bounty_status((SELECT id FROM seed_ids WHERE k = 'b_unattr'), 'archived', 'nonadmin');
    INSERT INTO results VALUES ('nonadmin_status', NULL, 'NO ERROR');
  EXCEPTION WHEN OTHERS THEN INSERT INTO results VALUES ('nonadmin_status', NULL, SQLSTATE || ' ' || SQLERRM); END;
END $$;
RESET ROLE;

SELECT set_config('request.jwt.claims', '{"role":"anon"}', true);
SET LOCAL ROLE anon;
DO $$
BEGIN
  BEGIN
    PERFORM public.admin_bounty_case((SELECT id FROM seed_ids WHERE k = 'b_choose'));
    INSERT INTO results VALUES ('anon_case', NULL, 'NO ERROR');
  EXCEPTION WHEN OTHERS THEN INSERT INTO results VALUES ('anon_case', NULL, SQLSTATE || ' ' || SQLERRM); END;
  BEGIN
    PERFORM public.admin_bounty_communications((SELECT id FROM seed_ids WHERE k = 'b_comm'));
    INSERT INTO results VALUES ('anon_comm', NULL, 'NO ERROR');
  EXCEPTION WHEN OTHERS THEN INSERT INTO results VALUES ('anon_comm', NULL, SQLSTATE || ' ' || SQLERRM); END;
END $$;
RESET ROLE;

-- ── As postgres: actor rules the triggers use ────────────────────────────
-- A signed-in poster who claims to be an admin is still the poster.
SELECT set_config('request.jwt.claims', jsonb_build_object(
  'sub', (SELECT id FROM seed_ids WHERE k = 'poster'), 'role', 'authenticated')::text, true);
SELECT set_config('app.actor', '{"kind":"admin","via":"forged"}', true);
INSERT INTO results SELECT 'spoof_admin', public.fn_bounty_event_actor((SELECT id FROM seed_ids WHERE k = 'poster'), NULL), NULL;
SELECT set_config('app.actor', '{"kind":"system","via":"forged"}', true);
INSERT INTO results SELECT 'spoof_system', public.fn_bounty_event_actor((SELECT id FROM seed_ids WHERE k = 'poster'), NULL), NULL;
SELECT set_config('app.actor', '', true);

-- No signed-in user and no actor: a service-role path. Still the poster, now labelled.
SELECT set_config('request.jwt.claims', '', true);
UPDATE public.bounties SET status = 'archived' WHERE id = (SELECT id FROM seed_ids WHERE k = 'b_unattr');

-- The absent-poster sweep, for real, inside this rolled-back transaction.
INSERT INTO results
SELECT 'sweep', jsonb_agg(to_jsonb(s)), NULL FROM public.fn_sweep_absent_posters(false, NULL) s;

-- ── Assertions ────────────────────────────────────────────────────────────
DO $$
DECLARE
  v jsonb; c jsonb; e record; n int; t text; s text;
  b_choose uuid := (SELECT id FROM seed_ids WHERE k = 'b_choose');
  b_status uuid := (SELECT id FROM seed_ids WHERE k = 'b_status');
  b_unattr uuid := (SELECT id FROM seed_ids WHERE k = 'b_unattr');
  b_sweep  uuid := (SELECT id FROM seed_ids WHERE k = 'b_sweep');
  v_admin  uuid := (SELECT id FROM seed_ids WHERE k = 'admin');
  v_poster uuid := (SELECT id FROM seed_ids WHERE k = 'poster');
BEGIN
  -- 1. Three expired, unopened offers: choosing, waiting on the poster.
  SELECT r.v INTO v FROM results r WHERE r.k = 'choose';
  IF v #>> '{stage,key}' <> 'choosing' THEN RAISE EXCEPTION 'FAIL 1 stage: %', v -> 'stage'; END IF;
  IF v #>> '{stage,waiting_on}' <> 'poster' THEN RAISE EXCEPTION 'FAIL 1 waiting_on: %', v -> 'stage'; END IF;
  IF jsonb_array_length(v -> 'offers') <> 3 THEN RAISE EXCEPTION 'FAIL 1 offers: %', v -> 'offers'; END IF;
  SELECT count(*) INTO n FROM jsonb_array_elements(v -> 'offers') o
   WHERE o -> 'poster_interacted_at' = 'null'::jsonb
     AND o ->> 'outcome' = 'past_expiry_still_open'
     AND (o ->> 'expires_at')::timestamptz < now()
     AND o ->> 'helper_name' IS NOT NULL
     AND o ? 'distance_mi' AND o ? 'is_far'  -- a trigger recomputes distance_mi
     AND o -> 'id_check' IS NOT NULL;
  IF n <> 3 THEN RAISE EXCEPTION 'FAIL 1 never-opened offers: % of 3: %', n, v -> 'offers'; END IF;
  IF v ->> 'class' <> 'external' OR v ->> 'payment_type' <> 'pays_at_hire' THEN
    RAISE EXCEPTION 'FAIL 1 class/payment: % %', v ->> 'class', v ->> 'payment_type';
  END IF;
  RAISE NOTICE 'PASS 1 3 unopened past-expiry offers -> stage choosing, waiting on poster since %, 3 never opened', v #>> '{stage,since}';

  -- 2. Admin status change: the event's actor is the admin.
  SELECT * INTO e FROM public.bounty_events
   WHERE bounty_id = b_status AND event_type = 'bounty.status_changed' AND metadata ->> 'to' = 'archived';
  IF NOT FOUND THEN RAISE EXCEPTION 'FAIL 2 no status event'; END IF;
  IF e.actor_id IS DISTINCT FROM v_admin OR e.metadata ->> 'actor_kind' <> 'admin'
     OR e.metadata ->> 'actor_via' <> 'admin_set_bounty_status' OR e.source <> 'system' THEN
    RAISE EXCEPTION 'FAIL 2 actor: % % % %', e.actor_id, e.metadata ->> 'actor_kind', e.metadata ->> 'actor_via', e.source;
  END IF;
  SELECT count(*) INTO n FROM public.bounty_events WHERE bounty_id = b_status AND event_type = 'admin.status_changed';
  IF n <> 1 THEN RAISE EXCEPTION 'FAIL 2 admin.status_changed count % (idempotent no-op wrote another?)', n; END IF;
  SELECT r.v #>> '{}' INTO t FROM results r WHERE r.k = 'actor_after_status';
  IF t <> '' THEN RAISE EXCEPTION 'FAIL 2 app.actor leaked after the call: %', t; END IF;
  RAISE NOTICE 'PASS 2 admin archive -> bounty.status_changed actor = admin %, kind admin, source system; app.actor restored; no-op repeat wrote nothing', v_admin;

  -- 3. Hard-deleted bounty opens from its id.
  SELECT r.v INTO v FROM results r WHERE r.k = 'del';
  IF NOT (v ->> 'found')::boolean OR NOT (v ->> 'deleted')::boolean
     OR v #>> '{bounty,title}' <> 'VERIFY deleted job' OR (v #>> '{bounty,poster_id}')::uuid <> v_poster
     OR v #>> '{deletion,event_type}' <> 'bounty.cancelled' THEN
    RAISE EXCEPTION 'FAIL 3 deleted rebuild: %', v;
  END IF;
  SELECT r.v INTO v FROM results r WHERE r.k = 'nothing';
  IF (v ->> 'found')::boolean THEN RAISE EXCEPTION 'FAIL 3 random id reported found'; END IF;
  RAISE NOTICE 'PASS 3 hard-deleted job rebuilt from bounty_events (title, poster, deletion event); unknown id -> found=false';

  -- 4. Messages tab returns no message text, for this bounty and every staging bounty with chat.
  SELECT r.v INTO v FROM results r WHERE r.k = 'comm';
  t := v::text;
  IF t ~ 'SECRET-' OR t ~ 'Welcome! You' OR t ~ 'Applied to this bounty' THEN
    RAISE EXCEPTION 'FAIL 4 text leaked: %', t;
  END IF;
  -- Person messages are exact. Automated: staging triggers add their own cards
  -- (e.g. on the seeded accepted offer), so at least the seeded one.
  IF (v #>> '{chat,by_side,helper,messages}')::int <> 1 OR (v #>> '{chat,by_side,helper,automated}')::int < 1
     OR (v #>> '{chat,by_side,poster,messages}')::int <> 1 OR (v #>> '{chat,by_side,poster,automated}')::int < 1 THEN
    RAISE EXCEPTION 'FAIL 4 counts: %', v -> 'chat';
  END IF;
  -- Staging triggers queue their own rows too (e.g. a quality nudge); check the seeded ones.
  IF jsonb_array_length(v -> 'notifications') <> 1
     OR v #>> '{notifications,0,recipient_role}' <> 'poster'
     OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v -> 'outbox') o
                     WHERE o ->> 'type' = 'verify_case' AND o ->> 'status' = 'pending'
                       AND o -> 'recipient_roles' = '["helper"]'::jsonb) THEN
    RAISE EXCEPTION 'FAIL 4 delivery rows: % %', v -> 'notifications', v -> 'outbox';
  END IF;
  IF (v #>> '{thread_read,available}')::boolean THEN RAISE EXCEPTION 'FAIL 4 thread_read available'; END IF;
  SELECT count(*) INTO n FROM results r WHERE r.k LIKE 'sweep_comm:%';
  FOR s IN
    SELECT DISTINCT m.text FROM results r
      JOIN public.conversations cv ON cv.bounty_id = substr(r.k, 12)::uuid
      JOIN public.messages m ON m.conversation_id = cv.id
     WHERE r.k LIKE 'sweep_comm:%' AND length(btrim(COALESCE(m.text, ''))) >= 6
  LOOP
    IF EXISTS (SELECT 1 FROM results r WHERE r.k LIKE 'sweep_comm:%' AND strpos(r.v::text, s) > 0) THEN
      RAISE EXCEPTION 'FAIL 4 message text found in communications output: %', left(s, 40);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM results r, jsonb_each(r.v) j WHERE r.k LIKE 'sweep_comm:%' AND j.value ? 'unavailable') THEN
    RAISE EXCEPTION 'FAIL 4 a section reported unavailable';
  END IF;
  RAISE NOTICE 'PASS 4 communications: counts per side, the seeded notification + outbox row with role and status, no text; % staging bounties with chat checked, no message text in any', n;

  -- 5. Escrow guard unchanged: 55000 while money is held.
  SELECT r.err INTO t FROM results r WHERE r.k = 'held_cancel';
  IF t NOT LIKE '55000 escrow_unsettled:%' THEN RAISE EXCEPTION 'FAIL 5 held cancel: %', t; END IF;
  SELECT r.v INTO v FROM results r WHERE r.k = 'held_case';
  IF v #>> '{money,hold_reason}' IS NULL OR (v #>> '{money,held}')::numeric <> 25 THEN
    RAISE EXCEPTION 'FAIL 5 held money: %', v -> 'money';
  END IF;
  RAISE NOTICE 'PASS 5 admin_set_bounty_status still refuses with %; case file shows held $% (%)', t, v #>> '{money,held}', v #>> '{money,hold_reason}';

  -- 6. Hired, helper wrote 1h ago -> working, waiting on helper; ID fields present.
  SELECT r.v INTO v FROM results r WHERE r.k = 'comm_case';
  IF v #>> '{stage,key}' <> 'working' OR v #>> '{stage,waiting_on}' <> 'helper' THEN
    RAISE EXCEPTION 'FAIL 6 stage: %', v -> 'stage';
  END IF;
  IF v #> '{people,helper,id_check}' IS NULL THEN RAISE EXCEPTION 'FAIL 6 helper id_check'; END IF;
  RAISE NOTICE 'PASS 6 hired + helper message 1h ago -> working, waiting on helper';

  -- 7. Negative controls.
  FOR t, s IN SELECT r.k, r.err FROM results r WHERE r.k IN ('nonadmin_case', 'nonadmin_comm', 'nonadmin_status', 'anon_case', 'anon_comm') LOOP
    IF s NOT LIKE '42501 %' THEN RAISE EXCEPTION 'FAIL 7 % not refused: %', t, s; END IF;
    RAISE NOTICE 'PASS 7 % -> %', t, s;
  END LOOP;
  SELECT count(*) INTO n FROM results r WHERE r.k IN ('nonadmin_case', 'nonadmin_comm', 'nonadmin_status', 'anon_case', 'anon_comm');
  IF n <> 5 THEN RAISE EXCEPTION 'FAIL 7 only % negative results', n; END IF;

  -- 8. Forged app.actor is ignored.
  SELECT r.v INTO v FROM results r WHERE r.k = 'spoof_admin';
  IF v ->> 'kind' <> 'poster' THEN RAISE EXCEPTION 'FAIL 8 forged admin: %', v; END IF;
  SELECT r.v INTO v FROM results r WHERE r.k = 'spoof_system';
  IF v ->> 'kind' <> 'poster' THEN RAISE EXCEPTION 'FAIL 8 forged system: %', v; END IF;
  RAISE NOTICE 'PASS 8 a signed-in poster setting app.actor to admin or system is still recorded as the poster';

  -- 9. Unattributed service-role change: still the poster, labelled.
  SELECT * INTO e FROM public.bounty_events WHERE bounty_id = b_unattr AND event_type = 'bounty.status_changed';
  IF e.actor_id IS DISTINCT FROM v_poster OR e.metadata ->> 'actor_kind' <> 'unattributed' OR e.source <> 'app' THEN
    RAISE EXCEPTION 'FAIL 9 unattributed: % % %', e.actor_id, e.metadata ->> 'actor_kind', e.source;
  END IF;
  RAISE NOTICE 'PASS 9 no user and no actor -> poster, actor_kind unattributed (unchanged credit, now labelled)';

  -- 10. The sweep archives as the system.
  SELECT * INTO e FROM public.bounty_events
   WHERE bounty_id = b_sweep AND event_type = 'bounty.status_changed' AND metadata ->> 'to' = 'archived';
  IF NOT FOUND THEN RAISE EXCEPTION 'FAIL 10 sweep did not archive b_sweep: %', (SELECT r.v FROM results r WHERE r.k = 'sweep'); END IF;
  IF e.actor_id IS NOT NULL OR e.metadata ->> 'actor_kind' <> 'system'
     OR e.metadata ->> 'actor_via' <> 'fn_sweep_absent_posters' OR e.source <> 'system' THEN
    RAISE EXCEPTION 'FAIL 10 sweep actor: % % % %', e.actor_id, e.metadata ->> 'actor_kind', e.metadata ->> 'actor_via', e.source;
  END IF;
  RAISE NOTICE 'PASS 10 fn_sweep_absent_posters archive -> actor NULL, kind system, via fn_sweep_absent_posters';
END $$;

-- Stage distribution across staging (information, not a check).
DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT stage ->> 'key' AS k, stage ->> 'waiting_on' AS w, count(*) AS n
             FROM stage_all GROUP BY 1, 2 ORDER BY 3 DESC LOOP
    RAISE NOTICE 'INFO stage % waiting on %: %', r.k, r.w, r.n;
  END LOOP;
END $$;

ROLLBACK;
