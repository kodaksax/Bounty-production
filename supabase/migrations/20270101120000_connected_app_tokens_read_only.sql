-- Connected apps (AI assistants signed in through Supabase Auth's OAuth 2.1
-- server) get a read-mostly Data API.
--
-- Why: the agent API (agent-api, phase 2) lets a poster sign in from an AI
-- app. Supabase issues that app an ordinary user access token with one extra
-- claim, client_id. Bounty's rule is that an agent never moves money on its
-- own, so a token issued to an app must not be able to hire, pay, release or
-- refund anything, whichever endpoint it is sent to. The edge functions that
-- move money refuse these tokens themselves (_shared/connected-app.ts). This
-- covers the other door, the Data API (PostgREST), with a pre-request check.
--
-- What an app token may do through the Data API:
--   * GET and HEAD: reads, still limited by row security. PostgREST runs them
--     read-only, so a volatile function can't be called this way either.
--   * PATCH /bounty_requests: the poster declining an applicant, the one write
--     agent-api offers (poster-web makes it as the user). Accepting through
--     this path is already refused by fn_bounty_requests_guard_assignment
--     ("request_acceptance_is_server_managed").
-- Everything else (every RPC call, every other insert, update or delete) is
-- refused with 403 for app tokens. Tokens without client_id (the app, the
-- website, the service role) are untouched: the function returns at once.
--
-- Rollback: ALTER ROLE authenticator RESET pgrst.db_pre_request;
--           NOTIFY pgrst, 'reload config';

CREATE OR REPLACE FUNCTION public.fn_request_client_id()
RETURNS text
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_raw text := current_setting('request.jwt.claims', true);
BEGIN
  IF v_raw IS NULL OR v_raw = '' THEN
    RETURN NULL;
  END IF;
  RETURN NULLIF(btrim(v_raw::jsonb ->> 'client_id'), '');
EXCEPTION WHEN others THEN
  -- Claims PostgREST could not parse never reach here; anything odd is
  -- treated as "no app", and row security still applies.
  RETURN NULL;
END;
$$;

COMMENT ON FUNCTION public.fn_request_client_id() IS
  'The OAuth client_id of the app a request''s token was issued to, or NULL for ordinary sign-ins. See 20270101120000.';

CREATE OR REPLACE FUNCTION public.fn_pgrst_pre_request()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = ''
AS $$
DECLARE
  v_method text;
  v_path text;
BEGIN
  IF public.fn_request_client_id() IS NULL THEN
    RETURN;
  END IF;

  v_method := upper(coalesce(current_setting('request.method', true), ''));
  v_path := rtrim(coalesce(current_setting('request.path', true), ''), '/');

  IF v_method IN ('GET', 'HEAD', 'OPTIONS') THEN
    RETURN;
  END IF;
  IF v_method = 'PATCH' AND v_path = '/bounty_requests' THEN
    RETURN;
  END IF;

  RAISE SQLSTATE 'PGRST' USING
    MESSAGE = json_build_object(
      'code', 'connected_app_not_allowed',
      'message', 'Apps connected to a Bounty account can read it but can''t make this change.',
      'hint', 'Do this in the Bounty app or at bountyfinder.net.'
    )::text,
    DETAIL = json_build_object('status', 403)::text;
END;
$$;

COMMENT ON FUNCTION public.fn_pgrst_pre_request() IS
  'PostgREST pre-request check: tokens issued to connected apps (client_id claim) may only read, and decline applicants. See 20270101120000.';

REVOKE ALL ON FUNCTION public.fn_request_client_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.fn_pgrst_pre_request() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.fn_request_client_id() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_pgrst_pre_request() TO anon, authenticated, service_role;

ALTER ROLE authenticator SET pgrst.db_pre_request = 'public.fn_pgrst_pre_request';
NOTIFY pgrst, 'reload config';
