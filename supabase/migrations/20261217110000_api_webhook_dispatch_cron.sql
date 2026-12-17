-- Send partner webhooks every minute, 17 Dec 2026.
-- Until now, a booking changed outside the API (an Operations cancel, a payment
-- landing late) told the partner only on the partner's next API call. pg_cron now
-- calls api-admin "dispatch" every minute through pg_net. That also ends unpaid
-- holds and guest changes on time.
--
-- SUPERSEDED (19 Dec security review): do NOT put the admin secret in Vault. pg_net's
-- request queue is open to PUBLIC, and the admin secret can create live keys. Migration
-- 20261219100000_partner_api_security.sql reschedules this job with a dispatch-only secret
-- (Vault name tahura_api_dispatch_secret). Until a secret exists, the job does nothing.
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
