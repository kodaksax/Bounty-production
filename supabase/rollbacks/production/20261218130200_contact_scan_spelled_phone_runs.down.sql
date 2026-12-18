-- Rollback for 20261218130200_contact_scan_spelled_phone_runs.sql
-- Restores fn_application_contact_info_kinds exactly as 20261207190000 defined it.

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_application_contact_info_kinds(p_text text)
RETURNS text[]
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Keep in step with lib/utils/application-message-rules.ts.
  -- Lower case or Capitalized only: "ASP.NET", "VB.NET", "Socket.IO" are not links.
  c_strong_cased constant text := 'com|Com|net|Net|org|Org|io|Io|ly|Ly|gg|Gg|xyz|Xyz|biz|Biz';
  c_word      constant text := 'co|app|me|info|us|tv|link|site|online|shop|store|dev|edu|gov|page|website|blog|tech';
  c_short     constant text := 'goo\.gl|is\.gd|v\.gd|linktr\.ee|t\.me|wa\.me';
  c_providers constant text := 'gmail|yahoo|hotmail|outlook|icloud|aol|protonmail|proton';
  c_words     constant text[] := ARRAY['zero','one','two','three','four','five','six','seven','eight','nine'];
  v_cased  text;
  v_lower  text;
  v_nolink text;
  v_kinds  text[] := ARRAY[]::text[];
  v_run    text;
  v_groups text[];
  v_digits text;
  v_shape  text;
  v_phone  boolean := false;
  i        int;
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN v_kinds;
  END IF;

  -- Normalize (case kept; see the WORD TLD check below).
  v_cased := normalize(p_text, NFKC);
  v_cased := regexp_replace(v_cased, '[\u200B-\u200D\u2060\uFEFF]', '', 'g');
  FOR i IN 1..10 LOOP
    v_cased := regexp_replace(v_cased, '\y' || c_words[i] || '\y', (i - 1)::text, 'gi');
  END LOOP;
  v_cased := regexp_replace(v_cased, '\s*[[({<]\s*(?:at|@)\s*[])}>]\s*', '@', 'gi');
  v_cased := regexp_replace(v_cased, '\s*[[({<]\s*(?:dot|\.)\s*[])}>]\s*', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+dot\s+', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+at\s+(?=(?:' || c_providers || ')\.)', '@', 'gi');
  -- "example . com" (spaces on both sides), and "example .com" with the TLD
  -- in lower case (case-sensitive). Never "by 5. Net cost" or "I know .NET well".
  v_cased := regexp_replace(v_cased, '\s+\.\s+(?=(?:com|net|org)\y)', '.', 'gi');
  v_cased := regexp_replace(v_cased, '\s+\.(?=(?:com|net|org)\y)', '.', 'g');
  v_cased := regexp_replace(v_cased, '([a-z0-9._%+-])\s*@\s*([a-z0-9])', '\1@\2', 'gi');
  v_lower := lower(v_cased);

  -- Phone: runs of digits with at most 3 separators between digits.
  FOR v_run IN
    SELECT m[1] FROM regexp_matches(v_lower, '(\+?[0-9](?:[ \t().-]{0,3}[0-9])*)', 'g') AS m
  LOOP
    v_groups := array_remove(regexp_split_to_array(v_run, '[^0-9]+'), '');
    v_digits := array_to_string(v_groups, '');
    IF left(v_run, 1) = '+' AND length(v_digits) BETWEEN 8 AND 15 THEN
      v_phone := true;
      EXIT;
    END IF;
    IF length(v_digits) = 10 OR (length(v_digits) = 11 AND left(v_digits, 1) = '1') THEN
      SELECT string_agg(length(g)::text, ',' ORDER BY ord) INTO v_shape
        FROM unnest(v_groups) WITH ORDINALITY AS u(g, ord);
      IF v_shape IN ('10', '11', '3,3,4', '1,3,3,4', '3,7', '1,3,7', '6,4', '1,10')
         OR NOT EXISTS (SELECT 1 FROM unnest(v_groups) g WHERE length(g) <> 1)
      THEN
        v_phone := true;
        EXIT;
      END IF;
    END IF;
  END LOOP;
  IF NOT v_phone
     AND v_lower ~ '\y(?:call|text|phone|cell|mobile|my number|number is)\y[^0-9]{0,15}[0-9]{3}[-. ][0-9]{4}(?![0-9])'
  THEN
    v_phone := true;
  END IF;
  IF v_phone THEN
    v_kinds := v_kinds || 'phone'::text;
  END IF;

  -- Email.
  IF v_lower ~ '[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}'
     OR v_lower ~ ('[a-z0-9._%+-]+@(?:' || c_providers || ')\y')
  THEN
    v_kinds := v_kinds || 'email'::text;
  END IF;

  -- Link (emails removed first, so an email is not also a link).
  v_nolink := regexp_replace(v_cased, '[a-z0-9._%+-]+@[a-z0-9.-]+', ' ', 'gi');
  IF lower(v_nolink) ~ '(?:https?://|www\.)\S+'
     -- Case-sensitive: never an ALL-CAPS TLD ("ASP.NET").
     OR v_nolink ~ ('(?:^|[^A-Za-z0-9_@])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:' || c_strong_cased || ')\y')
     -- Case-sensitive on purpose: "done.Me and my brother" is a sentence.
     OR v_nolink ~ ('(?:^|[^A-Za-z0-9_@])[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.(?:' || c_word || ')\y')
     OR lower(v_nolink) ~ ('(?:^|[^a-z0-9_])(?:' || c_short || ')\y')
  THEN
    v_kinds := v_kinds || 'link'::text;
  END IF;

  RETURN v_kinds;
END;
$$;

COMMENT ON FUNCTION public.fn_application_contact_info_kinds(text) IS
  'Kinds of contact details (phone, email, link) in an offer message. Mirrors findContactInfo in lib/utils/application-message-rules.ts (#1078).';

REVOKE ALL ON FUNCTION public.fn_application_contact_info_kinds(text) FROM PUBLIC, anon, authenticated;

COMMIT;
