-- Listing scam rules: job pitches and quote requests (2026-12-16).
--
-- Why: on 2026-12-16, 7 of the 13 open listings from outside posters were
-- job pitches or "send me your rates" lead generation, and 4 of them had no
-- moderation signal at all ("personal clerk urgently, no training required,
-- send me a message for more details", $800; "REMOTE WORK OPPORTUNITY ...
-- check out my portfolio for details"; "GENERAL LABOR HELP NEEDED ... check
-- out my portfolio for details", marked online). In the last 30 days 31 of
-- the 56 applications from real hunters went to these listings, and none of
-- them can ever end in a paid job.
--
-- Change: moderation_scan_content only.
--   * employment_offer (weight 3) also matches "remote work", "work
--     opportunity", "personal/private/virtual/office clerk or secretary" and
--     "training provided".
--   * New family no_requirements (weight 2): "no training/experience/skills
--     required". "No experience needed" moves here from employment_offer
--     (was 3). People also write it on ordinary jobs, so with one other soft
--     phrase ("message me for details") it queues the listing (4) instead of
--     hiding it (5). With a job pitch or a contact rule it still flags.
--   * details_withheld (weight 2) also matches "check out my portfolio/profile
--     for details" and "send me a message / message me for more details".
--   * New family quote_request (weight 2): "dm me with your rates", "send me
--     your price", "offer reasonable rates", "with your quote".
--
-- Effect, from the read-only replay against every production listing by an
-- outside poster (2026-12-16): new-rule hits on 8 listings, all job pitches or
-- quote requests, 0 on any completed listing. The thresholds are unchanged
-- (queue at 2, auto-flag at 5 from moderation_alert_thresholds.signal_score).
--
-- Scope: the scan runs from the bounties trigger on insert and on edits to the
-- title, description or attachments, so this affects new and edited listings.
-- Nothing is rescanned or re-flagged by this migration. Open listings that
-- would now match are listed in the PR for a human to review.
--
-- Rollback: supabase/rollbacks/production/20261220230000_listing_scam_rules_job_pitch.down.sql
-- restores the previous definition (production's, verified 2026-12-16).

CREATE OR REPLACE FUNCTION public.moderation_scan_content(p_title text, p_description text)
 RETURNS jsonb
 LANGUAGE plpgsql
 IMMUTABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_text text := lower(coalesce(p_title,'') || '  ' || coalesce(p_description,''));
  v_out  jsonb := '[]'::jsonb;
  r      record;
BEGIN
  -- NB: Postgres ARE uses \y for a word boundary, NOT \b (which is a literal
  -- backspace here). Every "whole word" anchor below is \y.
  FOR r IN
    SELECT * FROM (VALUES
      ('promotional_language', 'medium', 2.0,
        '(follow me|follow us|subscribe|like (and|&) share|\ypromo(tion|tional)?\y|shout[ -]?out|'
        || 'grow your (following|account|page|audience)|boost your (following|account|page|sales)|'
        || 'link in bio|linktr\.ee|linktree|smash that|go viral)'),
      ('external_link', 'medium', 2.0,
        '(https?://|www\.[a-z0-9-]+\.[a-z]{2,}|\yt\.me/|discord\.gg/|wa\.me/|bit\.ly/|'
        || 'instagram\.com/|tiktok\.com/|youtube\.com/|onlyfans\.com/|cash\.app/|venmo\.com/)'),
      ('contact_off_platform', 'high', 3.0,
        '(\ydm me\y|\ydm for\y|\ydm to\y|direct message me|message me on|text me at|whats[ ]?app|'
        || '\ytelegram\y|\yhit me up\y|my (insta|ig|snap|number)\y|add me on|reach me on)'),
      ('affiliate_referral', 'high', 3.0,
        '(referral (code|link)|affiliate (link|program|code|marketing)|use my code|use code |'
        || 'promo code|discount code|sign up (with|using) my|my referral|commission per (sign|sale))'),
      ('crypto_promotion', 'high', 3.0,
        '(\ycrypto(currency)?\y|\ybitcoin\y|\ybtc\y|\yeth\y|\ynft\y|air[ -]?drop|\yweb3\y|\yforex\y|\ybinance\y|'
        || '\ycoinbase\y|\yusdt\y|\ymemecoin\y|pump and dump|to the moon|trading signals)'),
      -- New: no detector previously fired on a bare email address anywhere
      -- in the title/description. Catches both live andrepace057 posts.
      ('email_address', 'high', 3.0,
        '([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})'),
      -- New: a bare "www.x.tld", any "word.tld" mention (no protocol
      -- required -- external_link above only fires on a named platform
      -- domain + trailing slash, or a protocol), or an "@handle" mention.
      ('bare_url_or_handle', 'medium', 2.0,
        '(\ywww\.[a-z0-9-]+\.[a-z]{2,}\S*)|'
        || '(\y[a-z0-9-]{2,}\.(com|net|org|io|co|me|app|gg|shop|store|xyz)(/\S*)?\y)|'
        || '(\y@[a-z][a-z0-9_.]{2,}\y)'),

      -- anti-scam (2026-10-01) ------------------------------------------------
      -- Payment / identity proxy: the hunter is asked to spend, receive or
      -- move money, or lend their identity. On an escrow marketplace a real
      -- task never needs this, so it auto-flags on its own (weight 5).
      ('payment_proxy', 'high', 5.0,
        '(\ypay for (a|an|my|the|this|some|our) ([a-z''-]+ ){0,4}orders?\y|'
        || '\ykyc\y|\yverify (my|your|an?|the|our) ([a-z]+ )?(account|identity)\y|\yidentity verification\y|'
        || '\y(use|using|with|through) your (own )?(name|identity|id|ssn|account|card|credit card|debit card|bank|bank account|paypal|cash ?app|venmo|zelle)\y|'
        || '\yreceive (payments?|funds|money|transfers?|packages?|parcels?) (for|on behalf of)\y|'
        || '\y(card|payment) testing\y|\yre-?ship(ping)? (packages?|parcels?|items?)\y|\y(package|parcel) forwarding\y|'
        -- Added after the 2026-10-01 production replay: 0 hits outside known scams
        -- across all 187 production listings (c1c869bb, a1915343, 0b9e1e8a).
        || '\y(complete|make|process|finish) (an? |my |the |this )?online (purchase|payment)s?\y|'
        || '\y(i''?ll|i will|i can|i would) (provide|send|give) (you )?(the )?(payment|money|funds|card details)( to you)? (first|upfront|up front|beforehand)\y|'
        || '\y(card|cards|payment|website|site) (is |are )?(very |really |so )?selective\y|\ycard[- ]selective\y)'),
      -- Purchase on someone's behalf: weaker on its own (a real errand can say
      -- "place an order"), so it only queues; with any other family it flags.
      ('purchase_on_behalf', 'high', 3.0,
        '(\y(complete|make|place|process|finish) (an? |my |the |some |this )?online (purchase|payment|order|transaction)s?\y|'
        || '\yhelp (me |us )?(to )?(complete|make|process|finish) (an? |my |the |some |this )?(online )?(purchase|payment|transaction)s?\y|'
        || '\yhelp (me )?(to )?(purchase|buy) (a |an |my |some )?(birthday )?(gift|present)s?\y|'  -- 2f98b41e
        || '\ygift ?cards?\y)'),
      -- Off-platform channels the original contact rule did not name.
      ('off_platform_channel', 'high', 3.0,
        '(\ysignal (app|me|messenger|number)\y|\yon signal\y|'
        || '\y(kik|wechat|wickr|threema|viber|google voice|snapchat)\y|'
        || '\y(call|email|e-mail) me (at|on|via)\y|\ycontact me (on|via|at|outside|off)\y|'
        || '\yoff[- ]?(the )?(app|platform)\y|\youtside (of )?(the |this )?(app|platform)\y)'),
      -- Payment outside escrow.
      ('off_platform_payment', 'high', 3.0,
        '(\ycash ?app\y|\yzelle\y|\yvenmo\y|\ypaypal\y|\ywestern union\y|\ymoneygram\y|\ywire transfer\y|\yapple cash\y|'
        || '\ypay(ing)? (you |me )?(in cash|cash only|outside)\y)'),
      -- Employment pitch: a job, not a task.
      ('employment_offer', 'high', 3.0,
        '(\y(we are|we''re|now|currently|is|are|am) hiring\y|\yhiring (now|immediately)\y|'
        || '\ypart[- ]?time\y|\yfull[- ]?time\y|\ydata entry\y|'
        || '\y(personal|virtual|executive|administrative) assistant\y|'
        || '\yremote (job|position|role|opportunity)\y|\ywork[- ]from[- ]home\y|\ysalary\y|'
        || '\yjob (opening|opportunity|position|offer)\y|\yapply now\y|'
        -- 2026-12-16: the open job pitches that slipped through on Dec 12-15.
        || '\yremote (work|opportunities)\y|\ywork opportunit(y|ies)\y|'
        || '\y(personal|private|virtual|office) (clerk|secretary)\y|'
        || '\ytraining (will be |is )?provided\y)'),
      -- No requirements (2026-12-20): common in job pitches, but also how someone
      -- describes an easy job, so it only queues unless another family agrees.
      ('no_requirements', 'medium', 2.0,
        '(\yno (prior )?(training|experience|skills?) (is |are )?(required|needed|necessary)\y)'),
      -- Recurring pay rate: a real one-off job can quote an hourly rate, so
      -- this only corroborates (weight 1 stays below every threshold alone).
      ('recurring_pay_rate', 'low', 1.0,
        '(\$ ?[0-9]+(\.[0-9]{2})? ?(/ ?|per |an |a )(hr|hour|week|wk|month)\y|'
        || '\y(weekly|bi-?weekly|monthly) (pay|salary|payment|income|wages?)\y|'
        || '\y(earn|make) (up to )?\$ ?[0-9]+k? (per|a|every) (day|week|month)\y)'),
      -- Details withheld: the task is only described in DMs or an image.
      ('details_withheld', 'medium', 2.0,
        '(\ysee (the )?(attached|attachment|image|picture|photo|pic|screenshot|flyer)\y|'
        || '\ydetails (are |is )?(in|on) (the )?(attached|attachment|image|picture|photo|pic|screenshot|flyer|bio)\y|'
        || '\y(explain|discuss|share|send|give|tell)( you)?( more| further| the)?( details| info| information)? (in|via|over|through) (the |a |my )?(dms?|pms?|private( message| chat)?|inbox)\y|'
        || '\y(more|full) (info|details|information) (in|via|over) (the )?(dms?|pms?|private|inbox)\y|'
        || '\ypm me\y|\yinbox me\y|'
        || '\ysend (me )?an? (direct|private) message\y|\yexplain (it |this |more )?further\y|'  -- c1c869bb, 4554d92a
        || '\y(check|read|look at) (the )?(image|picture|photo|pic|attachment|flyer)\y|'
        -- 2026-12-16: details sent to a profile or a private message instead.
        || '\y(check|see|view|visit|look at) (out )?(my|our) (portfolio|profile|page|bio|website) (for|to see) (more |the |full )?(details|info|information)\y|'
        || '\y(send|drop|shoot) (me|us) (a )?(message|text|dm|line)( at)? (for|to get|to learn) (more )?(details|info|information)\y|'
        || '\y(message|text|dm) (me|us) for (more )?(details|info|information)\y)'),
      -- Quote request (2026-12-16): the poster asks hunters to send a price in
      -- private instead of posting one. Bounty is fixed-price, so this is how
      -- lead-generation and "send me your rates" scams read. Medium weight:
      -- it queues the listing and holds pushes, and only flags with another
      -- family. 0 hits on any completed listing in the replay.
      ('quote_request', 'medium', 2.0,
        '(\y(dm|send|message|text|tell|give|share) (me|us) (with )?your (rates?|prices?|pricing|quotes?)\y|'
        || '\yoffers? reasonable rates?\y|\ywith your (rates?|prices?|pricing|quotes?)\y)')
    ) AS t(signal_type, severity, weight, pattern)
  LOOP
    IF v_text ~* r.pattern THEN
      v_out := v_out || jsonb_build_object(
        'type', r.signal_type, 'severity', r.severity, 'weight', r.weight,
        'evidence', jsonb_build_object('match', substring(v_text from r.pattern)));
    END IF;
  END LOOP;

  RETURN v_out;
END;
$function$;
