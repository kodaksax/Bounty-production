-- STAGING acceptance for 20261209120000_release_review_hold, at the database
-- layer, against the real tables and triggers. NEVER run on production.
--
-- Persists nothing: it is one DO statement that always ends by raising, so
-- Postgres rolls the whole thing back. The results are in the error message
-- ("ACCEPTANCE {...}"). It does not exercise the edge functions or Stripe.
--
--   npx supabase db query --linked -f scripts/sql/verify-release-review-hold-staging.sql
DO $acceptance$
DECLARE
  v_admin   uuid;
  v_new_p   uuid := gen_random_uuid();
  v_new_h   uuid := gen_random_uuid();
  v_old_p   uuid := gen_random_uuid();
  v_old_h   uuid := gen_random_uuid();
  v_user    uuid;
  v_out     jsonb := '{}'::jsonb;
  v_r       jsonb;
  v_b300    uuid;
  v_b40     uuid;
  v_bold    uuid;
  v_brej    uuid;
  v_review  uuid;
  v_tx      uuid;
  v_err     text;

BEGIN
  SELECT id INTO v_admin FROM auth.users WHERE raw_app_meta_data ->> 'role' = 'admin' LIMIT 1;

  FOREACH v_user IN ARRAY ARRAY[v_new_p, v_new_h, v_old_p, v_old_h] LOOP
    INSERT INTO auth.users (id, instance_id, aud, role, email, created_at, updated_at, raw_app_meta_data, raw_user_meta_data)
    VALUES (v_user, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
            'hold-acceptance-' || v_user || '@example.invalid',
            CASE WHEN v_user IN (v_old_p, v_old_h) THEN now() - interval '90 days' ELSE now() END,
            now(), '{}'::jsonb, '{}'::jsonb);
    INSERT INTO public.profiles (id, username)
    VALUES (v_user, 'acc' || substr(replace(v_user::text, '-', ''), 1, 12))
    ON CONFLICT (id) DO NOTHING;
  END LOOP;

  -- Fund both posters.
  PERFORM public.apply_deposit(v_new_p, 600, 'pi_acceptance_new_' || v_new_p, '{}'::jsonb);
  PERFORM public.apply_deposit(v_old_p, 600, 'pi_acceptance_old_' || v_old_p, '{}'::jsonb);
  PERFORM public.fn_record_radar_outcome(v_new_p, 'ch_acceptance_' || v_new_p,
    'pi_acceptance_new_' || v_new_p, 'wallet_deposit', 600, 'authorized', 'elevated', 70, NULL, now(), 'webhook');

  -- Four jobs: posted, escrowed, accepted, submitted.
  FOR i IN 1..4 LOOP
    DECLARE
      v_b      uuid := gen_random_uuid();
      v_poster uuid := CASE WHEN i = 3 THEN v_old_p ELSE v_new_p END;
      v_hunter uuid := CASE WHEN i = 3 THEN v_old_h ELSE v_new_h END;
      v_amount numeric := CASE WHEN i = 2 THEN 40 WHEN i = 4 THEN 150 ELSE 300 END;
    BEGIN
      INSERT INTO public.bounties (id, title, description, amount, poster_id, user_id, status, is_for_honor)
      VALUES (v_b, 'Rake and bag the front yard leaves',
              'Rake the leaves in the front yard, bag them and leave the bags by the kerb for pickup.',
              v_amount, v_poster, v_poster, 'open', false);
      PERFORM public.apply_escrow(v_poster, v_b, v_amount, 'acceptance escrow', '{}'::jsonb);
      IF i = 3 THEN
        UPDATE public.wallet_transactions SET created_at = now() - interval '2 hours'
         WHERE bounty_id = v_b AND type::text = 'escrow';
      END IF;
      UPDATE public.bounties SET status = 'in_progress', accepted_by = v_hunter WHERE id = v_b;
      INSERT INTO public.completion_submissions (bounty_id, hunter_id, message, proof_items, status, submitted_at)
      VALUES (v_b, v_hunter, 'done', '[]'::jsonb, 'pending', now());
      IF i = 1 THEN v_b300 := v_b; ELSIF i = 2 THEN v_b40 := v_b; ELSIF i = 3 THEN v_bold := v_b; ELSE v_brej := v_b; END IF;
    END;
  END LOOP;

  -- 1. New accounts, $300, released within minutes of funding.
  v_r := public.fn_evaluate_release_hold(v_b300, v_new_p, v_new_h, 300,
    (SELECT created_at FROM public.wallet_transactions WHERE bounty_id = v_b300 AND type::text = 'escrow'), 'v1');
  SELECT id INTO v_review FROM public.release_reviews WHERE bounty_id = v_b300;
  v_out := v_out || jsonb_build_object('new_300', jsonb_build_object(
    'decision', v_r ->> 'decision',
    'queue_status', (SELECT status FROM public.release_reviews WHERE bounty_id = v_b300),
    'radar', (SELECT radar_risk_level FROM public.release_reviews WHERE bounty_id = v_b300),
    'reasons', (SELECT to_jsonb(reasons) FROM public.release_reviews WHERE bounty_id = v_b300),
    'ops_alert', (SELECT count(*) FROM public.ops_alerts WHERE alert_key = 'release-held:' || v_b300 AND resolved_at IS NULL),
    'admin_page_rows', (SELECT count(*) FROM public.admin_alert_deliveries WHERE title = '[Ops] Release held: $300.00' AND created_at >= now())));

  BEGIN
    INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, description, status)
    VALUES (v_new_h, v_b300, 'release', 276, 'acceptance', 'pending');
    v_err := 'ALLOWED';
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;
  v_out := v_out || jsonb_build_object('held_release_insert', v_err);
  BEGIN
    INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, description, status)
    VALUES (v_new_p, v_b300, 'refund', 300, 'acceptance', 'pending');
    v_err := 'ALLOWED';
  EXCEPTION WHEN OTHERS THEN v_err := SQLERRM; END;
  v_out := v_out || jsonb_build_object('held_refund_insert', v_err);

  -- 2. $40 is untouched.
  v_r := public.fn_evaluate_release_hold(v_b40, v_new_p, v_new_h, 40, now(), 'v1');
  INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, description, status, metadata)
  VALUES (v_new_h, v_b40, 'release', 36.8, 'acceptance', 'pending', '{"platform_fee": 3.2}'::jsonb) RETURNING id INTO v_tx;
  PERFORM public.apply_release_tx(v_tx, v_new_h, 36.8);
  v_out := v_out || jsonb_build_object('small_40', jsonb_build_object(
    'decision', v_r ->> 'decision',
    'release_status', (SELECT status::text FROM public.wallet_transactions WHERE id = v_tx),
    'queue_rows', (SELECT count(*) FROM public.release_reviews WHERE bounty_id = v_b40),
    'alerts', (SELECT count(*) FROM public.ops_alerts WHERE alert_key LIKE '%' || v_b40)));

  -- 3. $300 funded two hours ago between established accounts.
  v_r := public.fn_evaluate_release_hold(v_bold, v_old_p, v_old_h, 300,
    (SELECT created_at FROM public.wallet_transactions WHERE bounty_id = v_bold AND type::text = 'escrow'), 'v1');
  INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, description, status, metadata)
  VALUES (v_old_h, v_bold, 'release', 276, 'acceptance', 'pending', '{"platform_fee": 24}'::jsonb) RETURNING id INTO v_tx;
  PERFORM public.apply_release_tx(v_tx, v_old_h, 276);
  v_out := v_out || jsonb_build_object('established_300', jsonb_build_object(
    'decision', v_r ->> 'decision',
    'release_status', (SELECT status::text FROM public.wallet_transactions WHERE id = v_tx),
    'queue_rows', (SELECT count(*) FROM public.release_reviews WHERE bounty_id = v_bold),
    'large_release_alerts', (SELECT count(*) FROM public.ops_alerts WHERE alert_key = 'release-large:' || v_bold)));

  -- 4. Approve the held $300 and run the release.
  PERFORM public.fn_approve_release_review(v_review, v_admin, v_b300, ARRAY['v1']);
  INSERT INTO public.wallet_transactions (user_id, bounty_id, type, amount, description, status, metadata)
  VALUES (v_new_h, v_b300, 'release', 276, 'acceptance', 'pending', '{"platform_fee": 24}'::jsonb) RETURNING id INTO v_tx;
  PERFORM public.apply_release_tx(v_tx, v_new_h, 276);
  PERFORM public.fn_finish_reviewed_release(v_review);
  v_out := v_out || jsonb_build_object('approve', jsonb_build_object(
    'release_status', (SELECT status::text FROM public.wallet_transactions WHERE id = v_tx),
    'helper_balance', (SELECT balance FROM public.profiles WHERE id = v_new_h),
    'bounty_status', (SELECT status::text FROM public.bounties WHERE id = v_b300),
    'submission', (SELECT status FROM public.completion_submissions WHERE bounty_id = v_b300),
    'log', (SELECT count(*) FROM public.admin_action_log WHERE action_type = 'release_review_approve' AND metadata ->> 'bounty_id' = v_b300::text),
    'alert_open', (SELECT count(*) FROM public.ops_alerts WHERE alert_key = 'release-held:' || v_b300 AND resolved_at IS NULL)));

  -- 5. Reject a second held release, as the signed-in admin.
  PERFORM public.fn_evaluate_release_hold(v_brej, v_new_p, v_new_h, 150, now(), 'v1');
  SELECT id INTO v_review FROM public.release_reviews WHERE bounty_id = v_brej;
  PERFORM set_config('request.jwt.claims',
    jsonb_build_object('sub', v_admin, 'role', 'authenticated', 'app_metadata', jsonb_build_object('role', 'admin'))::text, true);
  PERFORM public.admin_reject_release_review(v_review, 'Acceptance: suspected collusion');
  v_out := v_out || jsonb_build_object('reject', jsonb_build_object(
    'queue_status', (SELECT status FROM public.release_reviews WHERE id = v_review),
    'log', (SELECT reason FROM public.admin_action_log WHERE action_type = 'release_review_reject' AND metadata ->> 'bounty_id' = v_brej::text),
    'money_rows_besides_escrow', (SELECT count(*) FROM public.wallet_transactions WHERE bounty_id = v_brej AND type::text <> 'escrow'),
    'queue_listed', jsonb_array_length(public.admin_release_reviews())));

  RAISE EXCEPTION 'ACCEPTANCE %', v_out;
END
$acceptance$;
