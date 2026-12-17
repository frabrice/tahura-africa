-- Checks for 20261217100000_partner_api_v1_1.sql and 20261217110000_api_webhook_dispatch_cron.sql.
-- Never run this file alone: build-dry-run.sh puts it after both migrations (each run twice)
-- inside one transaction, and the last statement always raises, so nothing is ever kept.
-- Every booking, partner and rate made here disappears with the rollback.

DO $check$
DECLARE
  v_n integer := 0;
  v_fail text[] := '{}';
  v_partner uuid;
  v_partner2 uuid;
  v_host uuid;
  v_rule text;
  b1 uuid; b2 uuid; b3 uuid; b4 uuid; sb uuid;
  c1 uuid; c2 uuid; c3 uuid;
  v_l payout_ledger%ROWTYPE;
  v_payload jsonb;
  v_txt text;
BEGIN
  PERFORM set_config('app.bypass_financial_guard', 'true', true);

  -- ---------- objects exist once, after two runs ----------
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'bookings'
       AND column_name IN ('charge_currency','charge_rate','charge_total','charge_lines','refund_percent','refund_reason_code',
                           'refund_amount_usd','refund_amount_charge','refund_host_keeps_usd')) <> 9 THEN
    v_fail := v_fail || 'bookings is missing charge/refund columns'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'api_sandbox_bookings'
       AND column_name IN ('charge_currency','charge_rate','charge_total','charge_lines','refund_percent','refund_reason_code',
                           'refund_amount_usd','refund_amount_charge','refund_host_keeps_usd')) <> 9 THEN
    v_fail := v_fail || 'api_sandbox_bookings is missing charge/refund columns'::text; END IF;
  v_n := v_n + 1;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'api_partners' AND column_name = 'notify_traveler'
                  AND column_default = 'false' AND is_nullable = 'NO') THEN
    v_fail := v_fail || 'api_partners.notify_traveler missing or not default false'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM pg_trigger WHERE tgname IN ('trg_exchange_rates_touch','trg_exchange_rates_audit','trg_exchange_rates_sync_rule',
        'trg_system_rules_sync_rate','trg_protect_booking_api_money_fields') AND NOT tgisinternal) <> 5 THEN
    v_fail := v_fail || 'expected 5 new triggers, once each'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM cron.job WHERE jobname = 'tahura-api-webhook-dispatch') <> 1
     OR (SELECT schedule FROM cron.job WHERE jobname = 'tahura-api-webhook-dispatch') <> '* * * * *' THEN
    v_fail := v_fail || 'cron job tahura-api-webhook-dispatch should exist once, every minute'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT count(*) FROM exchange_rates WHERE currency IN ('RWF','USD')) <> 2 THEN
    v_fail := v_fail || 'exchange_rates should hold RWF and USD once each'::text; END IF;

  -- ---------- rates: seeded from the rule, kept equal both ways, audited ----------
  SELECT value INTO v_rule FROM system_rules WHERE name = 'USD to RWF rate';
  v_n := v_n + 1;
  IF (SELECT per_usd FROM exchange_rates WHERE currency = 'RWF') IS DISTINCT FROM coalesce(fn_positive_numeric(v_rule), 1300)
     OR (SELECT minor_units FROM exchange_rates WHERE currency = 'RWF') <> 0 THEN
    v_fail := v_fail || 'RWF rate does not match the USD to RWF rule, or minor_units is not 0'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT per_usd FROM exchange_rates WHERE currency = 'USD') <> 1 OR (SELECT minor_units FROM exchange_rates WHERE currency = 'USD') <> 2 THEN
    v_fail := v_fail || 'USD should be 1 with 2 minor units'::text; END IF;

  UPDATE system_rules SET value = '1411' WHERE name = 'USD to RWF rate';
  v_n := v_n + 1;
  IF (SELECT per_usd FROM exchange_rates WHERE currency = 'RWF') <> 1411 THEN
    v_fail := v_fail || 'editing the rule did not update exchange_rates RWF'::text; END IF;
  UPDATE exchange_rates SET per_usd = 1422, updated_by = 'dry-run' WHERE currency = 'RWF';
  v_n := v_n + 1;
  IF fn_positive_numeric((SELECT value FROM system_rules WHERE name = 'USD to RWF rate')) <> 1422 THEN
    v_fail := v_fail || 'editing exchange_rates RWF did not update the rule'::text; END IF;
  v_n := v_n + 1;
  IF NOT EXISTS (SELECT 1 FROM exchange_rate_history WHERE currency = 'RWF' AND new_per_usd = 1422 AND old_per_usd = 1411) THEN
    v_fail := v_fail || 'rate change was not recorded in exchange_rate_history'::text; END IF;
  INSERT INTO exchange_rates (currency, per_usd, minor_units, updated_by) VALUES ('KES', 129.5, 2, 'dry-run');
  v_n := v_n + 1;
  IF NOT EXISTS (SELECT 1 FROM exchange_rate_history WHERE currency = 'KES' AND action = 'insert') THEN
    v_fail := v_fail || 'adding a currency was not recorded'::text; END IF;
  v_n := v_n + 1;
  BEGIN
    INSERT INTO exchange_rates (currency, per_usd) VALUES ('kes1', 1);
    v_fail := v_fail || 'a bad currency code was accepted'::text;
  EXCEPTION WHEN check_violation THEN NULL; END;
  v_n := v_n + 1;
  IF fn_positive_numeric('abc') IS NOT NULL OR fn_positive_numeric(' 1300 ') <> 1300 OR fn_positive_numeric('-5') IS NOT NULL THEN
    v_fail := v_fail || 'fn_positive_numeric is wrong'::text; END IF;

  -- ---------- grants ----------
  v_n := v_n + 1;
  IF NOT has_table_privilege('anon', 'exchange_rates', 'SELECT') OR has_table_privilege('anon', 'exchange_rates', 'INSERT')
     OR has_table_privilege('anon', 'booking_changes', 'SELECT') OR has_table_privilege('authenticated', 'api_cancellation_policies', 'SELECT') THEN
    v_fail := v_fail || 'table grants are wrong'::text; END IF;
  v_n := v_n + 1;
  IF has_function_privilege('anon', 'public.fn_api_apply_booking_change(uuid, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.fn_api_refund_percent(uuid, numeric, text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.fn_api_apply_booking_change(uuid, text)', 'EXECUTE') THEN
    v_fail := v_fail || 'function grants are wrong'::text; END IF;

  -- ---------- set-up: a partner with webhooks and the Kivu Ride policy ----------
  INSERT INTO api_partners (name, slug) VALUES ('Dry run', 'dryrun-' || substr(md5(random()::text), 1, 8)) RETURNING id INTO v_partner;
  INSERT INTO api_partners (name, slug) VALUES ('Dry run 2', 'dryrun-' || substr(md5(random()::text), 1, 8)) RETURNING id INTO v_partner2;
  INSERT INTO api_webhooks (partner_id, mode, url, secret) VALUES (v_partner, 'live', 'https://example.com/live', 'whsec_dry'),
                                                                  (v_partner, 'test', 'https://example.com/test', 'whsec_dry');
  INSERT INTO api_cancellation_policies (partner_id, min_hours_before, visit_refund_pct) VALUES (v_partner, 24, 100), (v_partner, 0, 50);
  SELECT id INTO v_host FROM partner_hosts ORDER BY created_at LIMIT 1;

  v_n := v_n + 1;
  IF (SELECT notify_traveler FROM api_partners WHERE id = v_partner) IS DISTINCT FROM false THEN
    v_fail := v_fail || 'a new partner should not notify travelers'::text; END IF;
  v_n := v_n + 1;
  IF EXISTS (SELECT 1 FROM api_partners WHERE slug IN ('kivu-ride', 'kivuride')) AND
     (SELECT count(*) FROM api_cancellation_policies c JOIN api_partners p ON p.id = c.partner_id WHERE p.slug IN ('kivu-ride', 'kivuride')) <> 2 THEN
    v_fail := v_fail || 'Kivu Ride policy should have exactly 2 rows'::text; END IF;

  -- ---------- refund percent ----------
  v_n := v_n + 1;
  IF fn_api_refund_percent(v_partner, 48, 'traveler') <> 100 OR fn_api_refund_percent(v_partner, 24, 'traveler') <> 100
     OR fn_api_refund_percent(v_partner, 23.5, 'traveler') <> 50 OR fn_api_refund_percent(v_partner, 0.5, NULL) <> 50
     OR fn_api_refund_percent(v_partner, -2, 'traveler') <> 0 THEN
    v_fail := v_fail || 'policy percentages are wrong (expect 100 / 50 / 0)'::text; END IF;
  v_n := v_n + 1;
  IF fn_api_refund_percent(v_partner, -2, 'host') <> 100 OR fn_api_refund_percent(v_partner, 1, 'weather') <> 100
     OR fn_api_refund_percent(v_partner, 1, 'operations') <> 100 OR fn_api_refund_percent(v_partner, 1, 'payment_failed') <> 100 THEN
    v_fail := v_fail || 'host/weather/operations/payment_failed should refund 100'::text; END IF;
  v_n := v_n + 1;
  IF fn_api_refund_percent(v_partner2, 1, 'traveler') <> 100 THEN
    v_fail := v_fail || 'a partner without a policy should refund 100 (v1 behaviour)'::text; END IF;

  -- ---------- 1. a phone-only traveler, 2. the charge fixed at hold time ----------
  INSERT INTO bookings (booking_ref, api_partner_id, traveler_name, traveler_email, traveler_phone, booking_type, item_title, host_id,
                        booking_date, guests, subtotal, service_fee, total_amount, status, payment_status, hold_expires_at,
                        charge_currency, charge_rate, charge_total, charge_lines)
  VALUES ('DRY-' || substr(md5(random()::text), 1, 8), v_partner, 'Phone Only', '', '+250788000000', 'experience', 'Dry run', v_host,
          current_date + 10, 2, 36, 3.6, 39.6, 'pending', 'pending', now() + interval '10 minutes',
          'RWF', 1422, 56311, '[{"label":"x","amount":51192,"amount_minor":51192},{"label":"Service fee","amount":5119,"amount_minor":5119}]')
  RETURNING id INTO b1;
  v_n := v_n + 1;
  SELECT payload INTO v_payload FROM api_webhook_deliveries WHERE event = 'booking.created' AND payload->'data'->>'id' = b1::text;
  IF v_payload IS NULL OR v_payload->'data'->'amount_charge'->>'currency' <> 'RWF'
     OR (v_payload->'data'->'amount_charge'->>'total')::numeric <> 56311 OR v_payload->'data'->'refund' <> 'null'::jsonb THEN
    v_fail := v_fail || 'booking.created payload should carry amount_charge and no refund'::text; END IF;

  UPDATE bookings SET payment_status = 'paid', status = 'confirmed' WHERE id = b1;
  SELECT * INTO v_l FROM payout_ledger WHERE booking_id = b1;
  v_n := v_n + 1;
  IF v_l.id IS NULL OR v_l.gross_amount <> 39.6 OR v_l.status <> 'active' THEN
    v_fail := v_fail || 'paying should write an active ledger row of 39.60'::text; END IF;

  -- ---------- 3. refund split: 50 % keeps half the payout ----------
  UPDATE bookings SET status = 'cancelled', cancelled_by = 'partner_api', cancelled_at = now(),
         refund_percent = 50, refund_reason_code = 'traveler', refund_amount_usd = 19.8, refund_amount_charge = 28156,
         refund_host_keeps_usd = round(v_l.host_earning * 0.5, 2) WHERE id = b1;
  v_n := v_n + 1;
  IF (SELECT status FROM payout_ledger WHERE booking_id = b1) <> 'active'
     OR (SELECT gross_amount FROM payout_ledger WHERE booking_id = b1) <> 19.8
     OR (SELECT host_earning FROM payout_ledger WHERE booking_id = b1) <> round(v_l.host_earning * 0.5, 2)
     OR (SELECT platform_commission FROM payout_ledger WHERE booking_id = b1) <> round(v_l.platform_commission * 0.5, 2)
     OR (SELECT refunded_share FROM payout_ledger WHERE booking_id = b1) <> 0.5
     OR (SELECT amounts_before_refund->>'gross_amount' FROM payout_ledger WHERE booking_id = b1)::numeric <> 39.6 THEN
    v_fail := v_fail || 'a 50 % refund should keep half of each ledger amount'::text; END IF;
  v_n := v_n + 1;
  SELECT payload INTO v_payload FROM api_webhook_deliveries WHERE event = 'booking.cancelled' AND payload->'data'->>'id' = b1::text;
  IF v_payload IS NULL OR (v_payload->'data'->'refund'->>'percent')::numeric <> 50
     OR v_payload->'data'->'refund'->>'reason_code' <> 'traveler'
     OR (v_payload->'data'->'refund'->'amount_charge'->>'total')::numeric <> 28156 THEN
    v_fail := v_fail || 'booking.cancelled payload should carry the 50 % refund split'::text; END IF;
  -- cancelling again changes nothing
  UPDATE bookings SET updated_at = now() WHERE id = b1;
  v_n := v_n + 1;
  IF (SELECT gross_amount FROM payout_ledger WHERE booking_id = b1) <> 19.8 THEN
    v_fail := v_fail || 'the ledger changed again on a second update'::text; END IF;

  -- An Operations cancel (no refund fields) reverses everything, as in v1.
  INSERT INTO bookings (booking_ref, api_partner_id, traveler_name, traveler_email, booking_type, item_title, host_id,
                        booking_date, guests, subtotal, service_fee, total_amount, status, payment_status)
  VALUES ('DRY-' || substr(md5(random()::text), 1, 8), v_partner, 'Email Traveler', 'dry@example.com', 'experience', 'Dry run', v_host,
          current_date + 10, 1, 18, 1.8, 19.8, 'pending', 'pending') RETURNING id INTO b2;
  UPDATE bookings SET payment_status = 'paid', status = 'confirmed' WHERE id = b2;
  UPDATE bookings SET status = 'cancelled', cancelled_by = 'operations', cancelled_at = now() WHERE id = b2;
  v_n := v_n + 1;
  IF (SELECT status FROM payout_ledger WHERE booking_id = b2) <> 'reversed' THEN
    v_fail := v_fail || 'a cancel without refund_percent should reverse the whole payout'::text; END IF;
  v_n := v_n + 1;
  SELECT payload INTO v_payload FROM api_webhook_deliveries WHERE event = 'booking.cancelled' AND payload->'data'->>'id' = b2::text;
  IF v_payload IS NULL OR (v_payload->'data'->'refund'->>'percent')::numeric <> 100
     OR v_payload->'data'->'refund'->>'reason_code' <> 'operations' OR (v_payload->'data'->'refund'->>'amount_usd')::numeric <> 19.8
     OR v_payload->'data'->'amount_charge' <> 'null'::jsonb THEN
    v_fail := v_fail || 'an Operations cancel should send a 100 % refund block'::text; END IF;

  -- 0 % refund: the host keeps everything.
  INSERT INTO bookings (booking_ref, api_partner_id, traveler_name, traveler_email, booking_type, item_title, host_id,
                        booking_date, guests, subtotal, service_fee, total_amount, status, payment_status)
  VALUES ('DRY-' || substr(md5(random()::text), 1, 8), v_partner, 'Late', '', 'experience', 'Dry run', v_host,
          current_date, 1, 18, 1.8, 19.8, 'pending', 'pending') RETURNING id INTO b3;
  UPDATE bookings SET payment_status = 'paid', status = 'confirmed' WHERE id = b3;
  UPDATE bookings SET status = 'cancelled', cancelled_by = 'partner_api', cancelled_at = now(), refund_percent = 0 WHERE id = b3;
  v_n := v_n + 1;
  IF (SELECT status FROM payout_ledger WHERE booking_id = b3) <> 'active' OR (SELECT gross_amount FROM payout_ledger WHERE booking_id = b3) <> 19.8 THEN
    v_fail := v_fail || 'a 0 % refund should leave the payout as it was'::text; END IF;

  -- ---------- 5. guest change ----------
  INSERT INTO bookings (booking_ref, api_partner_id, traveler_name, traveler_email, booking_type, item_title, host_id,
                        booking_date, guests, subtotal, service_fee, total_amount, status, payment_status,
                        charge_currency, charge_rate, charge_total)
  VALUES ('DRY-' || substr(md5(random()::text), 1, 8), v_partner, 'Group', '', 'experience', 'Dry run', v_host,
          current_date + 5, 2, 36, 3.6, 39.6, 'pending', 'pending', 'RWF', 1422, 56311) RETURNING id INTO b4;
  UPDATE bookings SET payment_status = 'paid', status = 'confirmed' WHERE id = b4;
  INSERT INTO booking_changes (mode, booking_id, api_partner_id, old_guests, new_guests, new_subtotal, new_service_fee, new_total_usd,
                               amount_usd, charge_currency, charge_rate, new_charge_total, amount_charge, expires_at)
  VALUES ('live', b4, v_partner, 2, 3, 54, 5.4, 59.4, 19.8, 'RWF', 1422, 84467, 28156, now() + interval '10 minutes') RETURNING id INTO c1;
  v_n := v_n + 1;
  BEGIN
    INSERT INTO booking_changes (mode, booking_id, api_partner_id, old_guests, new_guests, new_subtotal, new_service_fee, new_total_usd, amount_usd, expires_at)
    VALUES ('live', b4, v_partner, 2, 4, 72, 7.2, 79.2, 39.6, now() + interval '10 minutes');
    v_fail := v_fail || 'a second pending change on one booking was accepted'::text;
  EXCEPTION WHEN unique_violation THEN NULL; END;
  v_n := v_n + 1;
  IF (SELECT guests FROM bookings WHERE id = b4) <> 2 THEN
    v_fail := v_fail || 'a pending change must not touch the booking'::text; END IF;
  v_txt := fn_api_apply_booking_change(c1, 'KRPAY-DRY-2');
  v_n := v_n + 1;
  IF v_txt <> 'applied' OR (SELECT guests FROM bookings WHERE id = b4) <> 3 OR (SELECT total_amount FROM bookings WHERE id = b4) <> 59.4
     OR (SELECT charge_total FROM bookings WHERE id = b4) <> 84467 OR (SELECT charge_rate FROM bookings WHERE id = b4) <> 1422 THEN
    v_fail := v_fail || 'applying a paid change should update guests and totals at the stored rate'::text; END IF;
  v_n := v_n + 1;
  IF (SELECT gross_amount FROM payout_ledger WHERE booking_id = b4) <> 59.4 THEN
    v_fail := v_fail || 'the ledger should be re-priced after a guest change'::text; END IF;
  v_n := v_n + 1;
  IF NOT EXISTS (SELECT 1 FROM api_webhook_deliveries WHERE event = 'booking.updated' AND payload->'data'->>'id' = b4::text
                  AND (payload->'data'->>'guests')::int = 3) THEN
    v_fail := v_fail || 'a guest change should send booking.updated with the new guests'::text; END IF;
  v_n := v_n + 1;
  v_txt := fn_api_apply_booking_change(c1, 'KRPAY-DRY-2');
  IF v_txt <> 'applied' OR (SELECT guests FROM bookings WHERE id = b4) <> 3 THEN
    v_fail := v_fail || 'applying a change twice should change nothing'::text; END IF;

  -- An unpaid change that ran out: expired, and the booking stays as it was.
  INSERT INTO booking_changes (mode, booking_id, api_partner_id, old_guests, new_guests, new_subtotal, new_service_fee, new_total_usd, amount_usd, expires_at)
  VALUES ('live', b4, v_partner, 3, 5, 90, 9, 99, 39.6, now() - interval '1 minute') RETURNING id INTO c2;
  v_n := v_n + 1;
  v_txt := fn_api_apply_booking_change(c2, 'KRPAY-DRY-3');
  IF v_txt <> 'expired' OR (SELECT guests FROM bookings WHERE id = b4) <> 3
     OR (SELECT status FROM bookings WHERE id = b4) <> 'confirmed' THEN
    v_fail := v_fail || 'a late change should expire and leave the booking confirmed'::text; END IF;
  INSERT INTO booking_changes (mode, booking_id, api_partner_id, old_guests, new_guests, new_subtotal, new_service_fee, new_total_usd, amount_usd, expires_at)
  VALUES ('live', b4, v_partner, 3, 4, 72, 7.2, 79.2, 19.8, now() - interval '1 minute') RETURNING id INTO c3;
  PERFORM fn_api_expire_holds();
  v_n := v_n + 1;
  IF (SELECT status FROM booking_changes WHERE id = c3) <> 'expired' OR (SELECT status FROM bookings WHERE id = b4) <> 'confirmed' THEN
    v_fail := v_fail || 'fn_api_expire_holds should expire unpaid changes and keep the booking'::text; END IF;

  -- ---------- sandbox mirrors live ----------
  INSERT INTO api_sandbox_bookings (api_partner_id, booking_type, item_title, booking_date, guests, traveler_name, traveler_email, traveler_phone,
                                    subtotal, service_fee, total_amount, charge_currency, charge_rate, charge_total, status, payment_status)
  VALUES (v_partner, 'experience', 'Dry run', current_date + 3, 2, 'Phone Only', '', '+250788000001', 36, 3.6, 39.6, 'USD', 1, 39.6, 'confirmed', 'paid')
  RETURNING id INTO sb;
  INSERT INTO booking_changes (mode, booking_id, api_partner_id, old_guests, new_guests, new_subtotal, new_service_fee, new_total_usd, amount_usd,
                               charge_currency, charge_rate, new_charge_total, amount_charge)
  VALUES ('test', sb, v_partner, 2, 1, 18, 1.8, 19.8, -19.8, 'USD', 1, 19.8, -19.8) RETURNING id INTO c1;
  v_txt := fn_api_apply_booking_change(c1);   -- call first: an IF's parts run in no set order
  v_n := v_n + 1;
  IF v_txt <> 'applied' OR (SELECT guests FROM api_sandbox_bookings WHERE id = sb) <> 1
     OR (SELECT charge_total FROM api_sandbox_bookings WHERE id = sb) <> 19.8 THEN
    v_fail := v_fail || 'a sandbox guest change should apply to api_sandbox_bookings'::text; END IF;
  UPDATE api_sandbox_bookings SET status = 'cancelled', cancelled_by = 'partner_api', cancelled_at = now(),
         refund_percent = 50, refund_reason_code = 'traveler', refund_amount_usd = 9.9, refund_amount_charge = 9.9 WHERE id = sb;
  v_n := v_n + 1;
  SELECT payload INTO v_payload FROM api_webhook_deliveries WHERE event = 'booking.cancelled' AND payload->'data'->>'id' = sb::text;
  IF v_payload IS NULL OR v_payload->'data'->>'mode' <> 'test' OR (v_payload->'data'->'refund'->>'percent')::numeric <> 50 THEN
    v_fail := v_fail || 'sandbox booking.cancelled should carry the refund split'::text; END IF;
  v_n := v_n + 1;
  BEGIN
    UPDATE api_sandbox_bookings SET refund_percent = 120 WHERE id = sb;
    v_fail := v_fail || 'a refund_percent over 100 was accepted'::text;
  EXCEPTION WHEN check_violation THEN NULL; END;

  -- ---------- the new money fields are protected from website logins ----------
  PERFORM set_config('app.bypass_financial_guard', 'false', true);
  v_n := v_n + 1;
  BEGIN
    UPDATE bookings SET charge_total = 1 WHERE id = b4;
    v_fail := v_fail || 'charge_total could be changed without the service role'::text;
  EXCEPTION WHEN raise_exception THEN NULL; END;
  PERFORM set_config('app.bypass_financial_guard', 'true', true);

  -- ---------- places taken counts pending guest increases (institutions) ----------
  v_n := v_n + 1;
  IF fn_api_places_taken('host', coalesce(v_host, gen_random_uuid()), current_date + 5) < 0 THEN
    v_fail := v_fail || 'fn_api_places_taken failed'::text; END IF;

  PERFORM set_config('app.bypass_financial_guard', 'false', true);
  IF cardinality(v_fail) > 0 THEN
    RAISE EXCEPTION 'DRY RUN FAILED: % of % checks failed: %', cardinality(v_fail), v_n, array_to_string(v_fail, ' | ');
  END IF;
  RAISE EXCEPTION 'DRY RUN PASSED: all % checks passed (migrations ran twice; everything is rolled back)', v_n;
END $check$;
