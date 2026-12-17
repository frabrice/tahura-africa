/*
  # Partner API security, 19 Dec 2026 (review of v1.1 and v1.2)

  1. Hosts cannot change the partner fields of their own bookings.
     A host may update its own bookings (status), and the money guards did not
     cover start_time, hold_expires_at, external_reference or traveler_phone.
     A host could set start_time to 00:00 to push a traveler's cancellation into
     a smaller refund, or clear hold_expires_at so a hold never ended.
     start_time comes with v1.2; it is guarded only if the column exists, so this
     file is safe before or after v1.2.

  2. (Checked, not changed here.) pg_net's request queue and http_post are open to
     PUBLIC by Supabase's own install, owned by supabase_admin, so this database user
     cannot revoke them. The `net` schema is not exposed by the API, so they cannot be
     reached from outside. Item 3 keeps the master secret out of that queue.

  3. The every-minute webhook job uses its own secret, which can only run
     "dispatch" (api-admin accepts TAHURA_API_DISPATCH_SECRET for that alone).
     The master admin secret, which can make live keys, never goes into the database.
     Before applying, store the new secret once in the SQL editor:
       SELECT vault.create_secret('<TAHURA_API_DISPATCH_SECRET>', 'tahura_api_dispatch_secret');
     and set the same value as the TAHURA_API_DISPATCH_SECRET function secret.
     Until the Vault secret exists, the job does nothing (as before).

  Safe to run twice.
*/

-- 1. Partner fields on bookings --------------------------------------------
DO $do$
DECLARE
  v_has_start_time boolean := EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'bookings' AND column_name = 'start_time');
BEGIN
  EXECUTE format($f$
CREATE OR REPLACE FUNCTION public.fn_protect_booking_api_money_fields()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $fn$
BEGIN
  IF auth.role() = 'service_role' OR current_setting('app.bypass_financial_guard', true) = 'true' THEN
    RETURN NEW;
  END IF;
  IF NEW.charge_currency IS DISTINCT FROM OLD.charge_currency
    OR NEW.charge_rate IS DISTINCT FROM OLD.charge_rate
    OR NEW.charge_total IS DISTINCT FROM OLD.charge_total
    OR NEW.charge_lines IS DISTINCT FROM OLD.charge_lines
    OR NEW.refund_percent IS DISTINCT FROM OLD.refund_percent
    OR NEW.refund_reason_code IS DISTINCT FROM OLD.refund_reason_code
    OR NEW.refund_amount_usd IS DISTINCT FROM OLD.refund_amount_usd
    OR NEW.refund_amount_charge IS DISTINCT FROM OLD.refund_amount_charge
    OR NEW.refund_host_keeps_usd IS DISTINCT FROM OLD.refund_host_keeps_usd
    OR NEW.api_partner_id IS DISTINCT FROM OLD.api_partner_id
    OR NEW.external_reference IS DISTINCT FROM OLD.external_reference
    OR NEW.hold_expires_at IS DISTINCT FROM OLD.hold_expires_at
    OR (OLD.api_partner_id IS NOT NULL AND NEW.traveler_phone IS DISTINCT FROM OLD.traveler_phone)
    %s
  THEN
    RAISE EXCEPTION 'Direct modification of charge, refund or partner fields on bookings is not permitted via the client';
  END IF;
  RETURN NEW;
END $fn$;
$f$, CASE WHEN v_has_start_time THEN 'OR NEW.start_time IS DISTINCT FROM OLD.start_time' ELSE '' END);
END $do$;

DROP TRIGGER IF EXISTS trg_protect_booking_api_money_fields ON bookings;
CREATE TRIGGER trg_protect_booking_api_money_fields BEFORE UPDATE ON bookings
  FOR EACH ROW EXECUTE FUNCTION public.fn_protect_booking_api_money_fields();

-- 3. The webhook job uses the dispatch-only secret ---------------------------
DO $do$
BEGIN
  PERFORM cron.unschedule(jobid) FROM cron.job WHERE jobname = 'tahura-api-webhook-dispatch';
  PERFORM cron.schedule(
    'tahura-api-webhook-dispatch',
    '* * * * *',
    $job$
      SELECT net.http_post(
        url := 'https://htzhwvthtcqudnxbsozd.supabase.co/functions/v1/api-admin',
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'X-Admin-Secret', s.decrypted_secret,
          'X-Admin-Actor', 'pg_cron'),
        body := '{"action":"dispatch"}'::jsonb,
        timeout_milliseconds := 20000)
      FROM vault.decrypted_secrets s
      WHERE s.name = 'tahura_api_dispatch_secret';
    $job$);
END $do$;
