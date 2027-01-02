-- Migration: normalize whitespace and invisible characters in contact detection
-- Date: 2026-12-31
-- Rollback: supabase/rollbacks/production/20261231120000_contact_scan_whitespace.down.sql
--
-- WHY
--   The phone rules read separators between digits and number words as
--   spaces or tabs only. Line breaks (LF, CRLF, U+2028/U+2029) and a few
--   characters that draw nothing (soft hyphen, direction marks) were not
--   treated as spacing, so the same number could read differently depending
--   on how the text was laid out.
--
-- WHAT
--   Re-creates fn_application_contact_info_kinds with the 20261228120000 body
--   plus one step right after the look-alike digits are folded: invisible
--   format characters are removed and every run of whitespace becomes one
--   space. Every rule after it is unchanged. fn_chat_contact_info_kinds and
--   the chat trigger (fn_messages_contact_before_escrow, including its
--   read-together window of recent messages) call this function, so they
--   pick it up with no change of their own. Mirrors foldContactSpacing in
--   supabase/functions/_shared/contact-details.ts, used by
--   lib/utils/application-message-rules.ts; both run against
--   __tests__/fixtures/application-contact-cases.json.
--
-- ORDER
--   No function deploy depends on it. Apply on its own, any time.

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
  c_tens      constant text[] := ARRAY['twenty','thirty','forty','fourty','fifty','sixty','seventy','eighty','ninety','ninty'];
  c_tens_d    constant text[] := ARRAY['2','3','4','4','5','6','7','8','9','9'];
  c_teens     constant text[] := ARRAY['ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen'];
  v_cased  text;
  v_base   text;
  v_spell  text;
  v_lower  text;
  v_nolink text;
  v_kinds  text[] := ARRAY[]::text[];
  v_run    text;
  v_groups text[];
  v_digits text;
  v_shape  text;
  v_phone  boolean := false;
  i        int;
  j        int;
  n        int;
  v_tok    text[];
  v_use    boolean[];
  v_before text;
  v_after  text;
  v_chain  text[];
BEGIN
  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RETURN v_kinds;
  END IF;

  -- Normalize (case kept; see the WORD TLD check below).
  v_cased := normalize(p_text, NFKC);
  -- Look-alike digits that NFKC leaves alone (20261225120000): keycap emoji
  -- (digit, U+FE0F, U+20E3), dingbat circled digits, keycap ten, Arabic-Indic.
  v_cased := regexp_replace(v_cased, '[\uFE0E\uFE0F\u20E3]', '', 'g');
  v_cased := replace(v_cased, chr(128287), '10');
  v_cased := replace(v_cased, '❿', '10');
  v_cased := replace(v_cased, '➉', '10');
  v_cased := replace(v_cased, '➓', '10');
  v_cased := translate(v_cased, '❶❷❸❹❺❻❼❽❾➀➁➂➃➄➅➆➇➈➊➋➌➍➎➏➐➑➒٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '12345678912345678912345678901234567890123456789');
  -- Spacing (20261231120000): characters that draw nothing (soft hyphen,
  -- direction marks, joiners, fillers, variation selectors) are dropped, and
  -- any run of whitespace (line breaks, tabs, no-break and other Unicode
  -- spaces) becomes one space, so text laid out over several lines is read
  -- the same as on one line. Mirrors foldContactSpacing in
  -- supabase/functions/_shared/contact-details.ts.
  v_cased := regexp_replace(v_cased, '[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]', '', 'g');
  v_cased := regexp_replace(v_cased, '[\s\u0085\u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000]+', ' ', 'g');
  v_base := v_cased;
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
  -- Spelled-out phone (20261218130200): a run that mixes number words with
  -- digits, split any way ("four one zero 5 five 5 01 99"). The shape list
  -- above only knows usual groupings, so "1,1,1,1,1,1,2,2" slipped through.
  -- Only runs with at least one number word count, so "sizes 10 12 14 16 18"
  -- stays allowed.
  IF NOT v_phone THEN
    v_spell := lower(regexp_replace(v_base, '[\u200B-\u200D\u2060\uFEFF]', '', 'g'));
    -- A digit glued to a word, "5fourty" or "four9" (20261228120000): split
    -- them so the word is read as a number word. Runs need a number word to
    -- count, so "2x4" or "5pm" stays allowed.
    v_spell := regexp_replace(v_spell, '([0-9])([a-z])', '\1 \2', 'g');
    v_spell := regexp_replace(v_spell, '([a-z])([0-9])', '\1 \2', 'g');
    FOR i IN 1..10 LOOP
      v_spell := regexp_replace(v_spell, '\y' || c_words[i] || '\y', '#' || (i - 1)::text, 'g');
    END LOOP;
    -- Two-digit words (20261223120000): "eighty one"/"eighty-one" is 81,
    -- "eighty" is 80, "twelve" is 12.
    FOR i IN 1..array_length(c_tens, 1) LOOP
      v_spell := regexp_replace(v_spell, '\y' || c_tens[i] || '[ \t-]+#([1-9])(?![0-9])', '#' || c_tens_d[i] || '\1', 'g');
      v_spell := regexp_replace(v_spell, '\y' || c_tens[i] || '\y', '#' || c_tens_d[i] || '0', 'g');
    END LOOP;
    FOR i IN 1..array_length(c_teens, 1) LOOP
      v_spell := regexp_replace(v_spell, '\y' || c_teens[i] || '\y', '#' || (i + 9)::text, 'g');
    END LOOP;
    FOR v_run IN
      SELECT m[1] FROM regexp_matches(v_spell, '(#?[0-9](?:[ \t().,-]{0,3}#?[0-9])*)', 'g') AS m
    LOOP
      CONTINUE WHEN strpos(v_run, '#') = 0;
      v_digits := regexp_replace(v_run, '[^0-9]', '', 'g');
      IF length(v_digits) = 10 OR (length(v_digits) = 11 AND left(v_digits, 1) = '1') THEN
        v_phone := true;
        EXIT;
      END IF;
    END LOOP;
  END IF;
  -- Split phone (20261227120000): "213555012 and 3", "213 & 5550123",
  -- "213/555/0123". Mirrors hasSplitPhone in contact-details.ts.
  IF NOT v_phone THEN
    SELECT array_agg(r.m[1] ORDER BY r.ord) INTO v_tok
      FROM regexp_matches(v_lower, '([0-9]+|[^0-9]+)', 'g') WITH ORDINALITY AS r(m, ord);
    n := coalesce(array_length(v_tok, 1), 0);
    v_use := array_fill(false, ARRAY[greatest(n, 1)]);
    FOR i IN 1..n LOOP
      CONTINUE WHEN v_tok[i] !~ '^[0-9]+$';
      v_before := coalesce(v_tok[i - 1], '');
      v_after := coalesce(v_tok[i + 1], '');
      v_use[i] := NOT (
        v_before ~ '[$£€¥]\s?$'
        OR v_after ~ '^\s?%'
        OR (v_before IN ('.', ',') AND i >= 3)
        OR (v_after IN ('.', ',') AND i + 2 <= n)
        OR v_tok[i] ~ '^(19|20)[0-9]{2}$'
      );
    END LOOP;
    <<split>>
    FOR i IN 1..n LOOP
      CONTINUE WHEN NOT v_use[i];
      v_chain := ARRAY[v_tok[i]];
      j := i + 2;
      WHILE j <= n AND array_length(v_chain, 1) < 4 LOOP
        EXIT WHEN length(v_tok[j - 1]) NOT BETWEEN 1 AND 12
          OR regexp_replace(v_tok[j - 1], '(^|[^a-z])(?:and|n|then|plus)(?=$|[^a-z])', '\1') !~ '^[^[:alpha:][:digit:]]{0,6}$'
          OR NOT v_use[j];
        v_chain := v_chain || v_tok[j];
        v_digits := array_to_string(v_chain, '');
        IF ((length(v_digits) = 10 AND v_digits ~ '^[2-9][0-9]{2}[2-9]')
            OR (length(v_digits) = 11 AND v_digits ~ '^1[2-9][0-9]{2}[2-9]'))
           AND EXISTS (SELECT 1 FROM unnest(v_chain) g WHERE length(g) >= 3)
           AND NOT (array_length(v_chain, 1) = 2 AND length(v_chain[1]) = 5 AND length(v_chain[2]) = 5)
        THEN
          v_phone := true;
          EXIT split;
        END IF;
        j := j + 2;
      END LOOP;
    END LOOP;
  END IF;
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
  'Kinds of contact details (phone, email, link) in an offer or chat message. Mirrors findContactInfo in lib/utils/application-message-rules.ts (#1078, spelled-out runs 20261218130200, two-digit words 20261223120000, look-alike digits 20261225120000, split numbers 20261227120000, glued number words 20261228120000, spacing 20261231120000).';

REVOKE ALL ON FUNCTION public.fn_application_contact_info_kinds(text) FROM PUBLIC, anon, authenticated;

COMMIT;
