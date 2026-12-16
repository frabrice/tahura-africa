-- Tahura partner API v1 (Kivu Ride first), 16 Dec 2026.
-- Partners call the api-v1 edge function with an API key. Keys, webhooks,
-- logs and the test sandbox live here; only the service role touches them
-- (RLS on, no policies). Keys are stored as SHA-256 hashes, never in clear.
-- Test keys work on api_sandbox_bookings, so tests never touch real bookings,
-- payments or the payout ledger. Safe to run twice.

CREATE TABLE IF NOT EXISTS api_partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,40}$'),
  contact_email text,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES api_partners(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  prefix text NOT NULL,                 -- first characters, to recognise a key in lists and logs
  key_hash text NOT NULL UNIQUE,        -- sha256 hex of the whole key
  label text NOT NULL DEFAULT '',
  created_by text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS api_keys_partner_idx ON api_keys (partner_id);

CREATE TABLE IF NOT EXISTS api_webhooks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES api_partners(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  url text NOT NULL CHECK (url ~ '^https://'),
  secret text NOT NULL,                 -- signs every delivery (HMAC-SHA256)
  events text[] NOT NULL DEFAULT ARRAY['booking.created', 'booking.paid', 'booking.updated', 'booking.cancelled', 'booking.expired'],
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_webhooks_partner_idx ON api_webhooks (partner_id, mode);

CREATE TABLE IF NOT EXISTS api_webhook_deliveries (
  id bigserial PRIMARY KEY,
  webhook_id uuid NOT NULL REFERENCES api_webhooks(id) ON DELETE CASCADE,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  event text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'delivered', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  last_status_code integer,
  last_error text,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX IF NOT EXISTS api_webhook_deliveries_due_idx ON api_webhook_deliveries (next_attempt_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS api_request_log (
  id bigserial PRIMARY KEY,
  partner_id uuid,
  key_id uuid,
  mode text,
  method text NOT NULL,
  path text NOT NULL,
  status integer NOT NULL,
  ms integer,
  ip text,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_request_log_partner_idx ON api_request_log (partner_id, created_at DESC);

-- Retry-safe writes: the same Idempotency-Key gives back the first answer.
CREATE TABLE IF NOT EXISTS api_idempotency (
  partner_id uuid NOT NULL,
  mode text NOT NULL,
  idem_key text NOT NULL,
  request_hash text NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (partner_id, mode, idem_key)
);

-- Bookings made through the API.
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS api_partner_id uuid REFERENCES api_partners(id);
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS external_reference text;   -- the partner's own id for this booking
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS hold_expires_at timestamptz;
ALTER TABLE bookings ADD COLUMN IF NOT EXISTS traveler_phone text;
CREATE UNIQUE INDEX IF NOT EXISTS bookings_api_external_ref_uniq ON bookings (api_partner_id, external_reference)
  WHERE api_partner_id IS NOT NULL AND external_reference IS NOT NULL;
CREATE INDEX IF NOT EXISTS bookings_api_partner_idx ON bookings (api_partner_id) WHERE api_partner_id IS NOT NULL;

-- The test sandbox: same shape as the API's view of a booking.
CREATE TABLE IF NOT EXISTS api_sandbox_bookings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  booking_ref text NOT NULL DEFAULT ('TEST-' || upper(substr(md5(random()::text), 1, 8))),
  api_partner_id uuid NOT NULL REFERENCES api_partners(id) ON DELETE CASCADE,
  external_reference text,
  booking_type text NOT NULL,
  item_id uuid,
  item_title text NOT NULL DEFAULT '',
  host_id uuid,
  guide_id uuid,
  institution_id uuid,
  partner_id uuid,
  program_ids uuid[] NOT NULL DEFAULT '{}',
  booking_date date NOT NULL,
  duration_days integer,
  guests integer NOT NULL,
  traveler_name text NOT NULL DEFAULT '',
  traveler_email text NOT NULL DEFAULT '',
  traveler_phone text,
  special_requests text NOT NULL DEFAULT '',
  subtotal numeric NOT NULL DEFAULT 0,
  service_fee numeric NOT NULL DEFAULT 0,
  total_amount numeric NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'completed', 'cancelled')),
  payment_status text NOT NULL DEFAULT 'pending' CHECK (payment_status IN ('pending', 'paid', 'failed')),
  payment_reference text,
  hold_expires_at timestamptz,
  cancellation_reason text,
  cancelled_at timestamptz,
  cancelled_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS api_sandbox_external_ref_uniq ON api_sandbox_bookings (api_partner_id, external_reference)
  WHERE external_reference IS NOT NULL;

DO $do$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['api_partners', 'api_keys', 'api_webhooks', 'api_webhook_deliveries', 'api_request_log',
                           'api_idempotency', 'api_sandbox_bookings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM anon, authenticated', t);
  END LOOP;
END $do$;

-- ------------------------------------------------------------
-- Webhook events come from the database, so a booking changed anywhere
-- (the API, Operations, a payment) tells the partner.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.fn_api_booking_payload(p_row jsonb, p_mode text)
RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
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
    'cancellation_reason', p_row->>'cancellation_reason',
    'created_at', p_row->>'created_at',
    'updated_at', p_row->>'updated_at');
$$;

CREATE OR REPLACE FUNCTION public.fn_api_booking_events()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_mode text := CASE WHEN TG_TABLE_NAME = 'api_sandbox_bookings' THEN 'test' ELSE 'live' END;
  v_events text[] := '{}';
  v_payload jsonb;
  v_ev text;
BEGIN
  IF NEW.api_partner_id IS NULL THEN RETURN NEW; END IF;

  IF TG_OP = 'INSERT' THEN
    v_events := array_append(v_events, 'booking.created');
  ELSE
    IF NEW.payment_status = 'paid' AND OLD.payment_status IS DISTINCT FROM 'paid' THEN v_events := array_append(v_events, 'booking.paid'); END IF;
    IF NEW.status = 'cancelled' AND OLD.status IS DISTINCT FROM 'cancelled' THEN
      v_events := array_append(v_events, CASE WHEN NEW.cancelled_by = 'hold_expired' THEN 'booking.expired' ELSE 'booking.cancelled' END);
    END IF;
    IF NEW.booking_date IS DISTINCT FROM OLD.booking_date OR NEW.guests IS DISTINCT FROM OLD.guests
       OR (NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('confirmed', 'completed')) THEN
      v_events := array_append(v_events, 'booking.updated');
    END IF;
  END IF;
  IF cardinality(v_events) = 0 THEN RETURN NEW; END IF;

  v_payload := fn_api_booking_payload(to_jsonb(NEW), v_mode);
  FOREACH v_ev IN ARRAY v_events LOOP
    INSERT INTO api_webhook_deliveries (webhook_id, event, payload)
    SELECT w.id, v_ev, jsonb_build_object('type', v_ev, 'created_at', now(), 'data', v_payload)
      FROM api_webhooks w
     WHERE w.partner_id = NEW.api_partner_id AND w.mode = v_mode AND w.active AND v_ev = ANY (w.events);
  END LOOP;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_api_booking_events ON bookings;
CREATE TRIGGER trg_api_booking_events AFTER INSERT OR UPDATE ON bookings
  FOR EACH ROW EXECUTE FUNCTION public.fn_api_booking_events();
DROP TRIGGER IF EXISTS trg_api_sandbox_booking_events ON api_sandbox_bookings;
CREATE TRIGGER trg_api_sandbox_booking_events AFTER INSERT OR UPDATE ON api_sandbox_bookings
  FOR EACH ROW EXECUTE FUNCTION public.fn_api_booking_events();

-- Unpaid API holds end after their 10 minutes: the booking is cancelled
-- (event booking.expired). Called by the API on every request and by the
-- dispatcher; returns how many holds ended.
CREATE OR REPLACE FUNCTION public.fn_api_expire_holds()
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE n integer := 0; m integer := 0;
BEGIN
  PERFORM set_config('app.bypass_financial_guard', 'true', true);
  UPDATE bookings SET status = 'cancelled', cancelled_by = 'hold_expired', cancelled_at = now(),
         cancellation_reason = 'Not paid within the hold time', updated_at = now()
   WHERE api_partner_id IS NOT NULL AND status = 'pending' AND payment_status <> 'paid'
     AND hold_expires_at IS NOT NULL AND hold_expires_at < now();
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE api_sandbox_bookings SET status = 'cancelled', cancelled_by = 'hold_expired', cancelled_at = now(),
         cancellation_reason = 'Not paid within the hold time', updated_at = now()
   WHERE status = 'pending' AND payment_status <> 'paid' AND hold_expires_at IS NOT NULL AND hold_expires_at < now();
  GET DIAGNOSTICS m = ROW_COUNT;
  PERFORM set_config('app.bypass_financial_guard', 'false', true);
  RETURN n + m;
END $$;

-- Places taken on a date for a host or an attraction (holds count until they end).
CREATE OR REPLACE FUNCTION public.fn_api_places_taken(p_kind text, p_id uuid, p_date date)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE p_kind
    WHEN 'host' THEN (SELECT count(*)::int FROM bookings b WHERE b.host_id = p_id AND b.booking_date = p_date
                        AND b.status <> 'cancelled'
                        AND (b.payment_status = 'paid' OR b.hold_expires_at IS NULL OR b.hold_expires_at > now()))
    WHEN 'institution' THEN (SELECT coalesce(sum(b.guests), 0)::int FROM bookings b WHERE b.institution_id = p_id AND b.booking_date = p_date
                        AND b.status <> 'cancelled'
                        AND (b.payment_status = 'paid' OR b.hold_expires_at IS NULL OR b.hold_expires_at > now()))
    ELSE 0 END;
$$;

-- Moving an API booking to another date (booking_date is a protected field).
CREATE OR REPLACE FUNCTION public.fn_api_move_booking(p_booking_id uuid, p_partner_id uuid, p_date date)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  PERFORM set_config('app.bypass_financial_guard', 'true', true);
  UPDATE bookings SET booking_date = p_date, updated_at = now()
   WHERE id = p_booking_id AND api_partner_id = p_partner_id AND status IN ('pending', 'confirmed');
  IF NOT FOUND THEN RAISE EXCEPTION 'Booking not found or cannot be moved'; END IF;
  PERFORM set_config('app.bypass_financial_guard', 'false', true);
END $$;

-- Logs and spent idempotency keys do not need to live for ever.
CREATE OR REPLACE FUNCTION public.fn_api_housekeeping()
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  DELETE FROM api_idempotency WHERE created_at < now() - interval '7 days';
  DELETE FROM api_request_log WHERE created_at < now() - interval '90 days';
  DELETE FROM api_webhook_deliveries WHERE created_at < now() - interval '30 days' AND status <> 'pending';
$$;

DO $do$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['fn_api_booking_events()', 'fn_api_expire_holds()', 'fn_api_places_taken(text, uuid, date)',
                           'fn_api_housekeeping()', 'fn_api_booking_payload(jsonb, text)',
                           'fn_api_move_booking(uuid, uuid, date)'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $do$;

-- Operations can see API bookings like any other; nothing else changes for them.
