-- Partner API v1.2: where and when a visit happens, so a partner (Kivu Ride) can bundle the ride.
-- Everything is optional and backward compatible. Safe to run twice.
--
--   meeting_point      jsonb {name, lat, lng, directions}   experiences, homestays, itineraries, programs
--   meeting_directions text                                 attractions (the place itself is location/lat/lng)
--   start_time         text "HH:MM"                         experiences, itineraries, programs
--   session_times      jsonb {"morning":"08:00",...}         experiences with several sessions a day
--   check_in_time / check_out_time text "HH:MM"             homestays
--   duration_hours     numeric                              experiences, itineraries, attractions (a typical visit)
--   access             jsonb {needs_4x4, vehicle_entry, notes}
--   return_same_place  boolean, default true
--   bookings.start_time / api_sandbox_bookings.start_time  the time the booking was made for
--   host_contact {name, phone} on a confirmed or paid booking (never on listings), for the partner's driver

-- ============================================================
-- 1. Validators (used by CHECK constraints)
-- ============================================================
CREATE OR REPLACE FUNCTION public.fn_valid_hhmm(p text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p IS NULL OR p ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$';
$$;

CREATE OR REPLACE FUNCTION public.fn_valid_meeting_point(p jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  -- CASE, not AND: the number casts must only run once the types are known.
  SELECT CASE
    WHEN p IS NULL THEN true
    WHEN jsonb_typeof(p) <> 'object' THEN false
    WHEN coalesce(jsonb_typeof(p->'lat'), '') <> 'number' OR coalesce(jsonb_typeof(p->'lng'), '') <> 'number' THEN false
    ELSE (p->>'lat')::numeric BETWEEN -90 AND 90
    AND (p->>'lng')::numeric BETWEEN -180 AND 180
    AND coalesce(jsonb_typeof(p->'name'), 'null') IN ('string', 'null')
    AND coalesce(jsonb_typeof(p->'directions'), 'null') IN ('string', 'null')
    AND length(coalesce(p->>'name', '')) <= 160
    AND length(coalesce(p->>'directions', '')) <= 500 END;
$$;

CREATE OR REPLACE FUNCTION public.fn_valid_access(p jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p IS NULL OR (
    jsonb_typeof(p) = 'object'
    AND coalesce(jsonb_typeof(p->'needs_4x4'), 'null') IN ('boolean', 'null')
    AND (p->'vehicle_entry' IS NULL OR jsonb_typeof(p->'vehicle_entry') = 'null'
         OR p->>'vehicle_entry' IN ('allowed', 'gate_drop_off', 'fee'))
    AND coalesce(jsonb_typeof(p->'notes'), 'null') IN ('string', 'null')
    AND length(coalesce(p->>'notes', '')) <= 500);
$$;

CREATE OR REPLACE FUNCTION public.fn_valid_session_times(p jsonb)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN p IS NULL THEN true WHEN jsonb_typeof(p) <> 'object' THEN false ELSE
    NOT EXISTS (SELECT 1 FROM jsonb_each(p) e
                    WHERE e.key NOT IN ('morning', 'midday', 'evening')
                       OR jsonb_typeof(e.value) <> 'string'
                       OR NOT public.fn_valid_hhmm(e.value #>> '{}')) END;
$$;

-- ============================================================
-- 2. Columns
-- ============================================================
DO $do$
DECLARE t text;
BEGIN
  -- Experiences, homestays and itineraries; host submissions carry the same fields.
  FOREACH t IN ARRAY ARRAY['partner_listings', 'listing_submissions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS meeting_point jsonb', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS start_time text', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS session_times jsonb', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS check_in_time text', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS check_out_time text', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS duration_hours numeric(5,2)', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS access jsonb', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS return_same_place boolean NOT NULL DEFAULT true', t);
  END LOOP;

  -- Attraction programs: only when the program meets somewhere other than the attraction.
  ALTER TABLE public.programs ADD COLUMN IF NOT EXISTS meeting_point jsonb;
  ALTER TABLE public.programs ADD COLUMN IF NOT EXISTS start_time text;
  ALTER TABLE public.programs ADD COLUMN IF NOT EXISTS access jsonb;
  ALTER TABLE public.programs ADD COLUMN IF NOT EXISTS return_same_place boolean NOT NULL DEFAULT true;

  -- Attractions: the place is already location/location_lat/location_lng.
  ALTER TABLE public.institution_profiles ADD COLUMN IF NOT EXISTS meeting_directions text;
  ALTER TABLE public.institution_profiles ADD COLUMN IF NOT EXISTS duration_hours numeric(5,2);
  ALTER TABLE public.institution_profiles ADD COLUMN IF NOT EXISTS access jsonb;
  ALTER TABLE public.institution_profiles ADD COLUMN IF NOT EXISTS return_same_place boolean NOT NULL DEFAULT true;

  ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS start_time text;
  ALTER TABLE public.api_sandbox_bookings ADD COLUMN IF NOT EXISTS start_time text;
END $do$;

-- ============================================================
-- 3. Checks (dropped and re-added, so the file runs twice)
-- ============================================================
DO $do$
DECLARE
  t text;
  c record;
BEGIN
  FOREACH t IN ARRAY ARRAY['partner_listings', 'listing_submissions'] LOOP
    FOR c IN SELECT * FROM (VALUES
      ('place_time_meeting_point', 'public.fn_valid_meeting_point(meeting_point)'),
      ('place_time_start_time', 'public.fn_valid_hhmm(start_time)'),
      ('place_time_session_times', 'public.fn_valid_session_times(session_times)'),
      ('place_time_check_in', 'public.fn_valid_hhmm(check_in_time)'),
      ('place_time_check_out', 'public.fn_valid_hhmm(check_out_time)'),
      ('place_time_duration', 'duration_hours IS NULL OR (duration_hours > 0 AND duration_hours <= 240)'),
      ('place_time_access', 'public.fn_valid_access(access)')) AS v(name, expr)
    LOOP
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', t, t || '_' || c.name);
      EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (%s)', t, t || '_' || c.name, c.expr);
    END LOOP;
  END LOOP;

  FOR c IN SELECT * FROM (VALUES
    ('programs', 'programs_place_time_meeting_point', 'public.fn_valid_meeting_point(meeting_point)'),
    ('programs', 'programs_place_time_start_time', 'public.fn_valid_hhmm(start_time)'),
    ('programs', 'programs_place_time_access', 'public.fn_valid_access(access)'),
    ('institution_profiles', 'institution_profiles_place_time_directions', 'meeting_directions IS NULL OR length(meeting_directions) <= 500'),
    ('institution_profiles', 'institution_profiles_place_time_duration', 'duration_hours IS NULL OR (duration_hours > 0 AND duration_hours <= 24)'),
    ('institution_profiles', 'institution_profiles_place_time_access', 'public.fn_valid_access(access)'),
    ('bookings', 'bookings_start_time_format', 'public.fn_valid_hhmm(start_time)'),
    ('api_sandbox_bookings', 'api_sandbox_bookings_start_time_format', 'public.fn_valid_hhmm(start_time)')) AS v(tbl, name, expr)
  LOOP
    EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT IF EXISTS %I', c.tbl, c.name);
    EXECUTE format('ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (%s)', c.tbl, c.name, c.expr);
  END LOOP;
END $do$;

-- Validators are used by row checks that anyone allowed to write the row runs.
GRANT EXECUTE ON FUNCTION public.fn_valid_hhmm(text), public.fn_valid_meeting_point(jsonb),
  public.fn_valid_access(jsonb), public.fn_valid_session_times(jsonb) TO anon, authenticated, service_role;

-- ============================================================
-- 4. Host contact for the partner's driver
-- ============================================================
-- A phone as E.164, or NULL. Rwandan local numbers (07…) get +250.
CREATE OR REPLACE FUNCTION public.fn_api_e164(p text)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN v ~ '^\+[1-9][0-9]{7,14}$' THEN v
    WHEN v ~ '^07[0-9]{8}$' THEN '+250' || substr(v, 2)
    WHEN v ~ '^2507[0-9]{8}$' THEN '+' || v
    ELSE NULL END
  FROM (SELECT regexp_replace(regexp_replace(coalesce(p, ''), '[\s().-]', '', 'g'), '^00', '+') AS v) x;
$$;

-- Who the driver calls: the host of a listing, else the listing's partner; for an attraction, its own
-- phone, else its account's. Only for a booking that is confirmed, completed or paid, and not cancelled:
-- a pending hold gets NULL. Never used for listings.
CREATE OR REPLACE FUNCTION public.fn_api_host_contact(p_row jsonb)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_name text;
  v_phone text;
  v_id uuid;
BEGIN
  IF p_row->>'status' = 'cancelled'
     OR NOT (p_row->>'status' IN ('confirmed', 'completed') OR p_row->>'payment_status' = 'paid') THEN
    RETURN NULL;
  END IF;
  BEGIN
    IF p_row->>'institution_id' IS NOT NULL THEN
      v_id := (p_row->>'institution_id')::uuid;
      SELECT i.name, coalesce(fn_api_e164(i.phone), fn_api_e164(u.phone)) INTO v_name, v_phone
        FROM institution_profiles i LEFT JOIN portal_users u ON u.id = i.portal_user_id
       WHERE i.portal_user_id = v_id;
    ELSE
      IF p_row->>'host_id' IS NOT NULL THEN
        SELECT h.name, fn_api_e164(h.phone) INTO v_name, v_phone FROM partner_hosts h WHERE h.id = (p_row->>'host_id')::uuid;
      END IF;
      IF v_phone IS NULL AND p_row->>'partner_id' IS NOT NULL THEN
        SELECT coalesce(v_name, u.name), fn_api_e164(u.phone) INTO v_name, v_phone FROM portal_users u WHERE u.id = (p_row->>'partner_id')::uuid;
      END IF;
    END IF;
  EXCEPTION WHEN invalid_text_representation THEN RETURN NULL;
  END;
  IF v_phone IS NULL THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('name', v_name, 'phone', v_phone);
END $$;
REVOKE ALL ON FUNCTION public.fn_api_e164(text), public.fn_api_host_contact(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_api_e164(text), public.fn_api_host_contact(jsonb) TO service_role;

-- ============================================================
-- 5. Webhook payload: same as v1.1, plus start_time and host_contact
-- ============================================================
CREATE OR REPLACE FUNCTION public.fn_api_booking_payload(p_row jsonb, p_mode text)
RETURNS jsonb LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'id', p_row->>'id',
    'object', 'booking',
    'mode', p_mode,
    'reference', p_row->>'booking_ref',
    'external_reference', p_row->>'external_reference',
    'type', p_row->>'booking_type',
    'listing_id', p_row->>'item_id',
    'title', p_row->>'item_title',
    'date', p_row->>'booking_date',
    'start_time', p_row->>'start_time',
    'duration_days', (p_row->>'duration_days')::int,
    'guests', (p_row->>'guests')::int,
    'status', p_row->>'status',
    'payment_status', p_row->>'payment_status',
    'hold_expires_at', p_row->>'hold_expires_at',
    'amount', jsonb_build_object(
      'currency', 'USD',
      'subtotal', (p_row->>'subtotal')::numeric,
      'service_fee', (p_row->>'service_fee')::numeric,
      'total', (p_row->>'total_amount')::numeric),
    'amount_charge', CASE WHEN p_row->>'charge_currency' IS NULL THEN NULL ELSE jsonb_build_object(
      'currency', p_row->>'charge_currency',
      'rate', (p_row->>'charge_rate')::numeric,
      'total', (p_row->>'charge_total')::numeric,
      'lines', coalesce(p_row->'charge_lines', '[]'::jsonb)) END,
    'refund', CASE WHEN p_row->>'status' = 'cancelled' AND p_row->>'payment_status' = 'paid' THEN jsonb_build_object(
      'percent', coalesce((p_row->>'refund_percent')::numeric, 100),
      'reason_code', coalesce(p_row->>'refund_reason_code', 'operations'),
      'amount_usd', coalesce((p_row->>'refund_amount_usd')::numeric, (p_row->>'total_amount')::numeric),
      'amount_charge', CASE WHEN p_row->>'charge_currency' IS NULL THEN NULL ELSE jsonb_build_object(
        'currency', p_row->>'charge_currency',
        'total', coalesce((p_row->>'refund_amount_charge')::numeric, (p_row->>'charge_total')::numeric)) END,
      'host_keeps_usd', coalesce((p_row->>'refund_host_keeps_usd')::numeric, 0)) END,
    'cancellation_reason', p_row->>'cancellation_reason',
    'host_contact', public.fn_api_host_contact(p_row),
    'created_at', p_row->>'created_at',
    'updated_at', p_row->>'updated_at');
$$;
REVOKE ALL ON FUNCTION public.fn_api_booking_payload(jsonb, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_api_booking_payload(jsonb, text) TO service_role;
