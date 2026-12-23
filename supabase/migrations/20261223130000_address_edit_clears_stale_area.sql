-- #1150: changing a job's address without coordinates left its old area.
--
-- When only bounties.location changes (installed builds before #1149 send just
-- the text; the new edit form too when its address lookup fails),
-- fn_bounties_privatize_location already clears the approximate map point,
-- because the old one is for the old address. It kept the old neighborhood and
-- ZIP, which describe the old address just as much, so a card could read
-- "Towson · Annapolis, MD" and ZIP-matched alerts went to the old area.
--
-- Now, on such an UPDATE, a neighborhood or ZIP the write did not itself change
-- is treated as stale: the neighborhood is cleared (the public label falls back
-- to the city from the new address), and the ZIP is taken from the end of the
-- new address when it has one, else cleared. Writes that send coordinates, or
-- that set the neighborhood/ZIP themselves, behave exactly as before.
--
-- Not done here (needs a decision, see the issue): looking the address up on
-- the server. A job left with no map point is already picked up by the
-- bounty_location_nudge reminder (BNTY-02), which asks the poster to fix Where.
--
-- The function below is the 20261001160000 definition with only that branch
-- added. Rollback: supabase/rollbacks/production/20261223130000_address_edit_clears_stale_area.down.sql

CREATE OR REPLACE FUNCTION public.fn_bounties_privatize_location()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $$
DECLARE
  v_priv          public.bounty_private_locations%ROWTYPE;
  v_has_priv      boolean := false;
  v_loc_changed   boolean;
  v_loc_removed   boolean := false;
  v_coords_sent   boolean;
  v_unit_changed  boolean;
  v_dirty         boolean := false;
  v_raw           text;
  v_angle         double precision;
  v_radius_m      double precision;
BEGIN
  IF TG_OP = 'INSERT' THEN
    v_loc_changed  := NULLIF(btrim(COALESCE(NEW.location, '')), '') IS NOT NULL;
    v_coords_sent  := NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL;
    v_unit_changed := NEW.unit IS NOT NULL;
  ELSE
    v_loc_changed  := NEW.location IS DISTINCT FROM OLD.location;
    -- Public latitude/longitude are always NULL after this trigger, so a
    -- client that round-trips the row sends NULLs back = "no change".
    v_coords_sent  := NEW.latitude IS NOT NULL AND NEW.longitude IS NOT NULL
                      AND (NEW.latitude IS DISTINCT FROM OLD.latitude
                           OR NEW.longitude IS DISTINCT FROM OLD.longitude);
    v_unit_changed := NEW.unit IS DISTINCT FROM OLD.unit;
    SELECT * INTO v_priv FROM public.bounty_private_locations WHERE bounty_id = NEW.id FOR UPDATE;
    v_has_priv := FOUND;
  END IF;

  -- Address text.
  IF v_loc_changed THEN
    v_raw := NULLIF(btrim(COALESCE(NEW.location, '')), '');
    IF v_raw IS NULL THEN
      -- Location removed (e.g. switched to online): forget every exact field.
      v_loc_removed := true;
      v_priv.address := NULL;
      v_priv.unit := NULL;
      v_priv.latitude := NULL;
      v_priv.longitude := NULL;
    ELSE
      v_priv.address := v_raw;
      IF NOT v_coords_sent THEN
        v_priv.unit := NULL;
        v_priv.latitude := NULL;
        v_priv.longitude := NULL;
        -- #1150: the area fields describe the old address. A client that
        -- only sends the new address text round-trips them unchanged, so a
        -- job moved to Annapolis kept "Towson". Keep a value only when this
        -- same write changed it; the ZIP is read from the new address when
        -- it ends in one ("..., MD 21401"), otherwise cleared.
        IF TG_OP = 'UPDATE' THEN
          IF NEW.neighborhood IS NOT DISTINCT FROM OLD.neighborhood THEN
            NEW.neighborhood := NULL;
          END IF;
          IF NEW.zip_code IS NOT DISTINCT FROM OLD.zip_code THEN
            NEW.zip_code := substring(v_raw FROM '\m[A-Za-z]{2}\s+(\d{5})(?:-\d{4})?\s*(?:,\s*(?:USA?|United States))?\s*$');
          END IF;
        END IF;
      END IF;
      NEW.location := COALESCE(public.fn_public_location_label(v_raw),
                               public.fn_public_neighborhood(NEW.neighborhood),
                               '');
    END IF;
    v_dirty := true;
  END IF;

  -- Coordinates.
  IF v_coords_sent THEN
    IF v_has_priv
       AND v_priv.latitude = NEW.latitude AND v_priv.longitude = NEW.longitude
       AND OLD.approx_latitude IS NOT NULL AND OLD.approx_longitude IS NOT NULL THEN
      -- Same exact point re-sent (the posting flow re-saves it): keep the
      -- existing jitter. Re-rolling it per save would leak the point by
      -- averaging.
      NEW.approx_latitude  := OLD.approx_latitude;
      NEW.approx_longitude := OLD.approx_longitude;
    ELSE
      v_angle    := random() * 2 * pi();
      v_radius_m := 120 + random() * 230;   -- uniform 120-350 m
      NEW.approx_latitude  := NEW.latitude + (v_radius_m * cos(v_angle)) / 111320.0;
      NEW.approx_longitude := NEW.longitude
                              + (v_radius_m * sin(v_angle)) / (111320.0 * cos(radians(NEW.latitude)));
      v_priv.latitude  := NEW.latitude;
      v_priv.longitude := NEW.longitude;
      v_dirty := true;
    END IF;
  ELSIF v_loc_removed OR (v_loc_changed AND NOT v_coords_sent) THEN
    NEW.approx_latitude  := NULL;
    NEW.approx_longitude := NULL;
  ELSIF TG_OP = 'UPDATE' THEN
    -- The approximate point is derived, never client-writable.
    NEW.approx_latitude  := OLD.approx_latitude;
    NEW.approx_longitude := OLD.approx_longitude;
  ELSE
    NEW.approx_latitude  := NULL;
    NEW.approx_longitude := NULL;
  END IF;

  -- Unit.
  IF v_unit_changed AND NOT v_loc_removed THEN
    v_priv.unit := NULLIF(btrim(COALESCE(NEW.unit, '')), '');
    v_dirty := true;
  END IF;

  -- Public row: only coarse values survive, whoever the writer is.
  NEW.latitude     := NULL;
  NEW.longitude    := NULL;
  NEW.unit         := NULL;
  NEW.neighborhood := public.fn_public_neighborhood(NEW.neighborhood);
  NEW.geom := CASE
    WHEN NEW.approx_latitude IS NOT NULL AND NEW.approx_longitude IS NOT NULL
    THEN ST_SetSRID(ST_MakePoint(NEW.approx_longitude, NEW.approx_latitude), 4326)::geography
  END;

  IF NOT v_dirty OR NOT (v_has_priv OR v_priv.address IS NOT NULL OR v_priv.unit IS NOT NULL
                         OR v_priv.latitude IS NOT NULL) THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'INSERT' THEN
    -- The bounty row doesn't exist yet. Hand the exact values to the AFTER
    -- INSERT trigger through a transaction-local setting, so the private row
    -- is only written for rows that really were inserted.
    PERFORM set_config(
      'bounty_location.p_' || replace(NEW.id::text, '-', ''),
      jsonb_build_object('address', v_priv.address, 'unit', v_priv.unit,
                         'latitude', v_priv.latitude, 'longitude', v_priv.longitude)::text,
      true);
  ELSE
    INSERT INTO public.bounty_private_locations AS p
      (bounty_id, address, unit, latitude, longitude, source, updated_at)
    VALUES (NEW.id, v_priv.address, v_priv.unit, v_priv.latitude, v_priv.longitude, 'write', now())
    ON CONFLICT (bounty_id) DO UPDATE
      SET address    = EXCLUDED.address,
          unit       = EXCLUDED.unit,
          latitude   = EXCLUDED.latitude,
          longitude  = EXCLUDED.longitude,
          updated_at = now();
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_bounties_privatize_location() FROM PUBLIC, anon, authenticated;
