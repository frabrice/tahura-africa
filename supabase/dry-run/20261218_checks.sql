-- Checks for 20261218100000_partner_api_v1_2_place_time.sql.
-- Never run this file alone: build-dry-run-v1-2.sh puts it after the migration (run twice)
-- inside one transaction, and the last statement always raises, so nothing is ever kept.

DO $check$
DECLARE
  v_n integer := 0;
  v_fail text[] := '{}';
  v_partner uuid;
  v_listing uuid;
  sb uuid;
  v_payload jsonb;
  v_ok boolean;
  v_host uuid;
BEGIN
  -- ---------- columns ----------
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'partner_listings'
       AND column_name IN ('meeting_point','start_time','session_times','check_in_time','check_out_time','duration_hours','access','return_same_place')) <> 8 THEN
    v_fail := v_fail || 'partner_listings is missing place/time columns'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'listing_submissions'
       AND column_name IN ('meeting_point','start_time','session_times','check_in_time','check_out_time','duration_hours','access','return_same_place')) <> 8 THEN
    v_fail := v_fail || 'listing_submissions is missing place/time columns'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'programs'
       AND column_name IN ('meeting_point','start_time','access','return_same_place')) <> 4 THEN
    v_fail := v_fail || 'programs is missing place/time columns'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'institution_profiles'
       AND column_name IN ('meeting_directions','duration_hours','access','return_same_place')) <> 4 THEN
    v_fail := v_fail || 'institution_profiles is missing place/time columns'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
       AND table_name IN ('bookings','api_sandbox_bookings') AND column_name = 'start_time') <> 2 THEN
    v_fail := v_fail || 'bookings/api_sandbox_bookings are missing start_time'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'return_same_place'
       AND column_default = 'true' AND is_nullable = 'NO') <> 4 THEN
    v_fail := v_fail || 'return_same_place should be NOT NULL DEFAULT true on 4 tables'::text; END IF;

  -- ---------- constraints, once each after two runs ----------
  v_n := v_n + 1;
  IF (SELECT count(*) FROM pg_constraint WHERE conname LIKE '%place_time%' AND contype = 'c') <> 20
     OR (SELECT count(*) FROM pg_constraint WHERE conname IN ('bookings_start_time_format','api_sandbox_bookings_start_time_format')) <> 2 THEN
    v_fail := v_fail || 'expected 22 place/time checks, once each'::text; END IF;

  -- ---------- validators ----------
  v_n := v_n + 1;
  IF NOT (fn_valid_hhmm('09:00') AND fn_valid_hhmm('23:59') AND fn_valid_hhmm(NULL)
          AND NOT fn_valid_hhmm('9:00') AND NOT fn_valid_hhmm('24:00') AND NOT fn_valid_hhmm('09:60') AND NOT fn_valid_hhmm('')) THEN
    v_fail := v_fail || 'fn_valid_hhmm is wrong'::text; END IF;
  v_n := v_n + 1;
  IF NOT (fn_valid_meeting_point('{"name":"Gate 2","lat":-1.9,"lng":30.7,"directions":"Akagera south entrance"}')
          AND fn_valid_meeting_point('{"lat":-1.9,"lng":30.7}') AND fn_valid_meeting_point(NULL)) THEN
    v_fail := v_fail || 'fn_valid_meeting_point refuses a good point'::text; END IF;
  v_n := v_n + 1;
  IF fn_valid_meeting_point('{"lat":"abc","lng":30.7}') OR fn_valid_meeting_point('{"lat":-1.9}')
     OR fn_valid_meeting_point('{"lat":100,"lng":30.7}') OR fn_valid_meeting_point('[1,2]')
     OR fn_valid_meeting_point(jsonb_build_object('lat', 1, 'lng', 2, 'directions', repeat('x', 501)))
     OR fn_valid_meeting_point('{"lat":1,"lng":2,"name":5}') THEN
    v_fail := v_fail || 'fn_valid_meeting_point accepts a bad point'::text; END IF;
  v_n := v_n + 1;
  IF NOT (fn_valid_access('{"needs_4x4":true,"vehicle_entry":"gate_drop_off","notes":"Last 3 km on dirt"}')
          AND fn_valid_access('{}') AND fn_valid_access('{"vehicle_entry":null}'))
     OR fn_valid_access('{"vehicle_entry":"walk"}') OR fn_valid_access('{"needs_4x4":"yes"}') OR fn_valid_access('"x"') THEN
    v_fail := v_fail || 'fn_valid_access is wrong'::text; END IF;
  v_n := v_n + 1;
  IF NOT fn_valid_session_times('{"morning":"08:00","evening":"16:30"}')
     OR fn_valid_session_times('{"night":"20:00"}') OR fn_valid_session_times('{"morning":"8"}') OR fn_valid_session_times('{"morning":8}') THEN
    v_fail := v_fail || 'fn_valid_session_times is wrong'::text; END IF;
  v_n := v_n + 1;
  IF NOT has_function_privilege('anon', 'fn_valid_access(jsonb)', 'EXECUTE')
     OR has_function_privilege('anon', 'fn_api_booking_payload(jsonb, text)', 'EXECUTE') THEN
    v_fail := v_fail || 'grants: validators open to all, payload for service_role only'::text; END IF;

  -- ---------- a listing takes the fields, and refuses bad ones ----------
  SELECT id INTO v_listing FROM partner_listings ORDER BY created_at LIMIT 1;
  IF v_listing IS NOT NULL THEN
    v_n := v_n + 1;
    UPDATE partner_listings SET meeting_point = '{"name":"Gate 2","lat":-1.9,"lng":30.7,"directions":"South entrance"}',
      start_time = '09:00', duration_hours = 3.5, access = '{"needs_4x4":true,"vehicle_entry":"fee"}', return_same_place = false
    WHERE id = v_listing;
    IF (SELECT start_time FROM partner_listings WHERE id = v_listing) <> '09:00' THEN
      v_fail := v_fail || 'a listing should keep its place/time fields'::text; END IF;
    v_n := v_n + 1;
    v_ok := false;
    BEGIN
      UPDATE partner_listings SET access = '{"vehicle_entry":"walk"}' WHERE id = v_listing;
    EXCEPTION WHEN check_violation THEN v_ok := true;
    END;
    IF NOT v_ok THEN v_fail := v_fail || 'a listing should refuse a bad vehicle_entry'::text; END IF;
  END IF;

  -- ---------- sandbox booking: start_time stored and in the webhook payload ----------
  SELECT id INTO v_partner FROM api_partners ORDER BY created_at LIMIT 1;
  IF v_partner IS NOT NULL THEN
    v_n := v_n + 1;
    v_ok := false;
    BEGIN
      INSERT INTO api_sandbox_bookings (api_partner_id, booking_type, item_title, booking_date, guests, traveler_name, traveler_email,
                                        subtotal, service_fee, total_amount, status, payment_status, start_time)
      VALUES (v_partner, 'experience', 'Dry run', current_date + 3, 1, 'Dry Run', '', 10, 1, 11, 'pending', 'pending', '25:00');
    EXCEPTION WHEN check_violation THEN v_ok := true;
    END;
    IF NOT v_ok THEN v_fail := v_fail || 'the sandbox should refuse start_time 25:00'::text; END IF;

    v_n := v_n + 1;
    INSERT INTO api_sandbox_bookings (api_partner_id, booking_type, item_title, booking_date, guests, traveler_name, traveler_email,
                                      subtotal, service_fee, total_amount, status, payment_status, start_time)
    VALUES (v_partner, 'experience', 'Dry run', current_date + 3, 1, 'Dry Run', '', 10, 1, 11, 'pending', 'pending', '09:30')
    RETURNING id INTO sb;
    SELECT fn_api_booking_payload(to_jsonb(s), 'test') INTO v_payload FROM api_sandbox_bookings s WHERE s.id = sb;
    IF v_payload->>'start_time' IS DISTINCT FROM '09:30' OR v_payload->>'date' IS NULL OR v_payload->'amount' IS NULL THEN
      v_fail := v_fail || 'the webhook payload should carry start_time (and keep the v1.1 fields)'::text; END IF;
  END IF;

  -- ---------- host contact (for the partner's driver) ----------
  v_n := v_n + 1;
  IF fn_api_e164('0788 123 456') IS DISTINCT FROM '+250788123456' OR fn_api_e164('00250788123456') IS DISTINCT FROM '+250788123456'
     OR fn_api_e164('250788123456') IS DISTINCT FROM '+250788123456' OR fn_api_e164('+1 (415) 555-0100') IS DISTINCT FROM '+14155550100'
     OR fn_api_e164('call me') IS NOT NULL OR fn_api_e164('') IS NOT NULL OR fn_api_e164(NULL) IS NOT NULL THEN
    v_fail := v_fail || 'fn_api_e164 is wrong'::text; END IF;
  v_n := v_n + 1;
  IF has_function_privilege('anon', 'fn_api_host_contact(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'fn_api_host_contact(jsonb)', 'EXECUTE') THEN
    v_fail := v_fail || 'fn_api_host_contact must be service_role only'::text; END IF;
  SELECT id INTO v_host FROM partner_hosts ORDER BY created_at LIMIT 1;
  IF v_host IS NOT NULL AND v_partner IS NOT NULL THEN
    UPDATE partner_hosts SET phone = '0788 000 111' WHERE id = v_host;
    INSERT INTO api_sandbox_bookings (api_partner_id, booking_type, item_title, booking_date, guests, traveler_name, traveler_email,
                                      subtotal, service_fee, total_amount, status, payment_status, host_id)
    VALUES (v_partner, 'experience', 'Dry run', current_date + 3, 1, 'Dry Run', '', 10, 1, 11, 'pending', 'pending', v_host)
    RETURNING id INTO sb;
    v_n := v_n + 1;
    SELECT fn_api_booking_payload(to_jsonb(s), 'test') INTO v_payload FROM api_sandbox_bookings s WHERE s.id = sb;
    IF NOT (v_payload ? 'host_contact') OR v_payload->'host_contact' <> 'null'::jsonb THEN
      v_fail := v_fail || 'a pending hold must get host_contact null'::text; END IF;
    v_n := v_n + 1;
    UPDATE api_sandbox_bookings SET status = 'confirmed', payment_status = 'paid' WHERE id = sb;
    SELECT fn_api_booking_payload(to_jsonb(s), 'test') INTO v_payload FROM api_sandbox_bookings s WHERE s.id = sb;
    IF v_payload->'host_contact'->>'phone' IS DISTINCT FROM '+250788000111' THEN
      v_fail := v_fail || 'a paid booking should carry the host phone as E.164'::text; END IF;
    v_n := v_n + 1;
    UPDATE api_sandbox_bookings SET status = 'cancelled' WHERE id = sb;
    SELECT fn_api_booking_payload(to_jsonb(s), 'test') INTO v_payload FROM api_sandbox_bookings s WHERE s.id = sb;
    IF v_payload->'host_contact' <> 'null'::jsonb THEN
      v_fail := v_fail || 'a cancelled booking must get host_contact null'::text; END IF;
  END IF;

  IF cardinality(v_fail) > 0 THEN
    RAISE EXCEPTION 'DRY RUN FAILED: % of % checks failed: %', cardinality(v_fail), v_n, array_to_string(v_fail, ' | ');
  END IF;
  RAISE EXCEPTION 'DRY RUN PASSED: all % checks passed (migration ran twice; everything is rolled back)', v_n;
END $check$;
