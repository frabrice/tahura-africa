-- Send partner webhooks every minute, 17 Dec 2026.
-- Until now, a booking changed outside the API (an Operations cancel, a payment
-- landing late) told the partner only on the partner's next API call. pg_cron now
-- calls api-admin "dispatch" every minute through pg_net. That also ends unpaid
-- holds and guest changes on time.
--
-- The admin secret is read from Vault, never written here. Before (or after) applying,
-- store it once, in the SQL editor, with the same value as the TAHURA_API_ADMIN_SECRET
-- function secret:
--   SELECT vault.create_secret('<TAHURA_API_ADMIN_SECRET>', 'tahura_api_admin_secret');
-- Until that secret exists, the job does nothing.
-- Safe to run twice.

CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;
CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;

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
      WHERE s.name = 'tahura_api_admin_secret';
    $job$);
END $do$;
