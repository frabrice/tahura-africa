-- Checks for 20261219090000_ops_partner_names.sql and 20261219100000_partner_api_security.sql.
-- Run inside the dry-run transaction; always ends with an exception, so nothing is kept.
DO $chk$
DECLARE
  v_fail text[] := '{}';
  v_ops uuid;
  v_nonops uuid;
  v_booking uuid;
  v_n int;
  v_ok boolean;
  v_has_start boolean := EXISTS (SELECT 1 FROM information_schema.columns
    WHERE table_schema='public' AND table_name='bookings' AND column_name='start_time');
BEGIN
  -- 1. ops_api_partner_names: Ops only
  IF has_function_privilege('anon', 'public.ops_api_partner_names()', 'execute') THEN
    v_fail := array_append(v_fail, 'anon can execute ops_api_partner_names'); END IF;
  SELECT auth_user_id INTO v_ops FROM portal_users WHERE portal_type='operations' AND is_active AND auth_user_id IS NOT NULL LIMIT 1;
  SELECT u.id INTO v_nonops FROM auth.users u WHERE NOT EXISTS (
    SELECT 1 FROM portal_users p WHERE p.auth_user_id=u.id AND p.portal_type='operations') LIMIT 1;
  IF v_ops IS NULL THEN v_fail := array_append(v_fail, 'no ops user to test with'); ELSE
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_ops, 'role', 'authenticated')::text, true);
    SET LOCAL ROLE authenticated;
    SELECT count(*) INTO v_n FROM public.ops_api_partner_names();
    RESET ROLE;
    IF v_n < 1 THEN v_fail := array_append(v_fail, 'ops user sees no partner names'); END IF;
  END IF;
  IF v_nonops IS NOT NULL THEN
    PERFORM set_config('request.jwt.claims', json_build_object('sub', v_nonops, 'role', 'authenticated')::text, true);
    v_ok := false;
    BEGIN
      SET LOCAL ROLE authenticated;
      PERFORM * FROM public.ops_api_partner_names();
    EXCEPTION WHEN insufficient_privilege THEN v_ok := true;
    END;
    RESET ROLE;
    IF NOT v_ok THEN v_fail := array_append(v_fail, 'non-ops user can read partner names'); END IF;
  END IF;
  -- authenticated still cannot read api_partners or api_keys directly
  IF has_table_privilege('authenticated', 'public.api_partners', 'select')
     OR has_table_privilege('authenticated', 'public.api_keys', 'select') THEN
    v_fail := array_append(v_fail, 'authenticated can select api tables'); END IF;

  -- 2. Partner fields are guarded for website logins, not for the service role
  SELECT id INTO v_booking FROM bookings ORDER BY created_at DESC LIMIT 1;
  IF v_booking IS NULL THEN v_fail := array_append(v_fail, 'no booking to test with'); ELSE
    PERFORM set_config('request.jwt.claims', json_build_object('sub', coalesce(v_nonops, gen_random_uuid()), 'role', 'authenticated')::text, true);
    v_ok := false;
    BEGIN UPDATE bookings SET hold_expires_at = now() + interval '9 days' WHERE id = v_booking;
    EXCEPTION WHEN raise_exception THEN v_ok := true; END;
    IF NOT v_ok THEN v_fail := array_append(v_fail, 'client could change hold_expires_at'); END IF;
    v_ok := false;
    BEGIN UPDATE bookings SET external_reference = 'x-dry-run' WHERE id = v_booking;
    EXCEPTION WHEN raise_exception THEN v_ok := true; END;
    IF NOT v_ok THEN v_fail := array_append(v_fail, 'client could change external_reference'); END IF;
    IF v_has_start THEN
      v_ok := false;
      BEGIN EXECUTE 'UPDATE bookings SET start_time = ''00:00'' WHERE id = $1 AND start_time IS DISTINCT FROM ''00:00''' USING v_booking;
        -- no row changed counts as a pass only if the value was already 00:00
        GET DIAGNOSTICS v_n = ROW_COUNT; IF v_n = 0 THEN v_ok := true; END IF;
      EXCEPTION WHEN raise_exception THEN v_ok := true; END;
      IF NOT v_ok THEN v_fail := array_append(v_fail, 'client could change start_time'); END IF;
    END IF;
    -- an ordinary status update still works
    v_ok := true;
    BEGIN UPDATE bookings SET special_requests = special_requests WHERE id = v_booking;
    EXCEPTION WHEN OTHERS THEN v_ok := false; END;
    IF NOT v_ok THEN v_fail := array_append(v_fail, 'ordinary update now refused'); END IF;
    -- the service role is not blocked
    PERFORM set_config('request.jwt.claims', json_build_object('role', 'service_role')::text, true);
    v_ok := true;
    BEGIN UPDATE bookings SET hold_expires_at = hold_expires_at, external_reference = external_reference WHERE id = v_booking;
    EXCEPTION WHEN OTHERS THEN v_ok := false; END;
    IF NOT v_ok THEN v_fail := array_append(v_fail, 'service role refused'); END IF;
  END IF;

  -- 3. pg_cron (postgres) can still call net.http_post
  IF NOT has_function_privilege('postgres', 'net.http_post(text,jsonb,jsonb,jsonb,integer)', 'execute') THEN
    v_fail := array_append(v_fail, 'postgres (pg_cron) cannot call net.http_post'); END IF;

  -- 4. The job uses the dispatch-only secret, once
  SELECT count(*) INTO v_n FROM cron.job WHERE jobname = 'tahura-api-webhook-dispatch';
  IF v_n <> 1 THEN v_fail := array_append(v_fail, ('webhook jobs: ' || v_n)); END IF;
  IF NOT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'tahura-api-webhook-dispatch'
                 AND command LIKE '%tahura_api_dispatch_secret%' AND command NOT LIKE '%tahura_api_admin_secret%') THEN
    v_fail := array_append(v_fail, 'job does not use the dispatch secret'); END IF;

  IF array_length(v_fail, 1) IS NULL THEN
    RAISE EXCEPTION 'DRY RUN PASSED (start_time column present: %)', v_has_start;
  ELSE
    RAISE EXCEPTION 'DRY RUN FAILED: %', array_to_string(v_fail, '; ');
  END IF;
END $chk$;
