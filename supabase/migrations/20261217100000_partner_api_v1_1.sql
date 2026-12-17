-- Tahura partner API v1.1 (for Kivu Explore), 17 Dec 2026.
-- Everything here is additive: old callers see the same fields as before.
--   1. Traveler notices: API partners tell their own travelers (notify_traveler, off by default).
--   2. Currencies are data: exchange_rates (+ history). Bookings keep the charge currency,
--      rate and total fixed when they are held.
--   3. Refund split on cancel: a per-partner policy plus a reason code. Only the refunded
--      share of the payout is reversed.
--   4. Guest-count changes (booking_changes): an increase waits for the difference to be paid.
-- Safe to run twice.

-- ============================================================
-- 1. Traveler notices
-- ============================================================
ALTER TABLE api_partners ADD COLUMN IF NOT EXISTS notify_traveler boolean NOT NULL DEFAULT false;
COMMENT ON COLUMN api_partners.notify_traveler IS
  'When false (the default), Tahura never emails the traveler of this partner''s bookings: the partner is the seller and tells the traveler itself. Hosts are told as usual.';

-- ============================================================
-- 2. Exchange rates
-- ============================================================
CREATE TABLE IF NOT EXISTS exchange_rates (
  currency text PRIMARY KEY CHECK (currency ~ '^[A-Z]{3}$'),
  per_usd numeric NOT NULL CHECK (per_usd > 0),          -- units of this currency for 1 USD
  minor_units integer NOT NULL DEFAULT 2 CHECK (minor_units BETWEEN 0 AND 3),  -- RWF 0, USD 2
  active boolean NOT NULL DEFAULT true,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by text
);

CREATE TABLE IF NOT EXISTS exchange_rate_history (
  id bigserial PRIMARY KEY,
  currency text NOT NULL,
  action text NOT NULL,
  old_per_usd numeric,
  new_per_usd numeric,
  old_active boolean,
  new_active boolean,
  changed_by text,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS exchange_rate_history_currency_idx ON exchange_rate_history (currency, changed_at DESC);

ALTER TABLE exchange_rates ENABLE ROW LEVEL SECURITY;
ALTER TABLE exchange_rate_history ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON exchange_rates FROM anon, authenticated;
REVOKE ALL ON exchange_rate_history FROM anon, authenticated;
GRANT SELECT ON exchange_rates TO anon, authenticated;                 -- rates are public prices
GRANT INSERT, UPDATE ON exchange_rates TO authenticated;               -- Operations only (policies below)
GRANT SELECT ON exchange_rate_history TO authenticated;

DROP POLICY IF EXISTS exchange_rates_read ON exchange_rates;
CREATE POLICY exchange_rates_read ON exchange_rates FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS exchange_rates_ops_insert ON exchange_rates;
CREATE POLICY exchange_rates_ops_insert ON exchange_rates FOR INSERT TO authenticated WITH CHECK (public.is_active_ops_admin());
DROP POLICY IF EXISTS exchange_rates_ops_update ON exchange_rates;
CREATE POLICY exchange_rates_ops_update ON exchange_rates FOR UPDATE TO authenticated
  USING (public.is_active_ops_admin()) WITH CHECK (public.is_active_ops_admin());
DROP POLICY IF EXISTS exchange_rate_history_ops_read ON exchange_rate_history;
CREATE POLICY exchange_rate_history_ops_read ON exchange_rate_history FOR SELECT TO authenticated USING (public.is_active_ops_admin());

-- Every change is recorded, with who made it.
CREATE OR REPLACE FUNCTION public.fn_exchange_rates_audit()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_who text;
BEGIN
  v_who := coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                    (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'),
                    current_user);
  IF TG_OP = 'DELETE' THEN
    INSERT INTO exchange_rate_history (currency, action, old_per_usd, old_active, changed_by)
    VALUES (OLD.currency, 'delete', OLD.per_usd, OLD.active, v_who);
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.per_usd IS NOT DISTINCT FROM OLD.per_usd AND NEW.active IS NOT DISTINCT FROM OLD.active THEN
    RETURN NEW;
  END IF;
  INSERT INTO exchange_rate_history (currency, action, old_per_usd, new_per_usd, old_active, new_active, changed_by)
  VALUES (NEW.currency, lower(TG_OP),
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.per_usd END, NEW.per_usd,
          CASE WHEN TG_OP = 'UPDATE' THEN OLD.active END, NEW.active,
          coalesce(NEW.updated_by, v_who));
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.fn_exchange_rates_touch()
RETURNS trigger LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  NEW.currency := upper(NEW.currency);
  NEW.updated_at := now();
  IF TG_OP = 'UPDATE' AND NEW.updated_by IS NOT DISTINCT FROM OLD.updated_by THEN
    NEW.updated_by := coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                               (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'),
                               current_user);
  END IF;
  RETURN NEW;
END $$;

-- A rule value as a positive number, or NULL (never an error).
CREATE OR REPLACE FUNCTION public.fn_positive_numeric(p text)
RETURNS numeric LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE v numeric;
BEGIN
  v := trim(p)::numeric;
  RETURN CASE WHEN v > 0 THEN v END;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END $$;

-- The website and the Operations "USD to RWF rate" rule keep working: the rule and the
-- RWF row stay equal whichever one is edited.
CREATE OR REPLACE FUNCTION public.fn_exchange_rates_sync_rule()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.currency = 'RWF' THEN
    UPDATE system_rules SET value = NEW.per_usd::text, updated_at = now()
     WHERE name = 'USD to RWF rate' AND fn_positive_numeric(value) IS DISTINCT FROM NEW.per_usd;
  END IF;
  RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.fn_system_rules_sync_rate()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NEW.name = 'USD to RWF rate' AND fn_positive_numeric(NEW.value) IS NOT NULL THEN
    INSERT INTO exchange_rates (currency, per_usd, minor_units, updated_by)
    VALUES ('RWF', fn_positive_numeric(NEW.value), 0, 'system_rules')
    ON CONFLICT (currency) DO UPDATE SET per_usd = EXCLUDED.per_usd,
      updated_by = 'system_rules: ' || coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''),
                                                (nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'), current_user)
      WHERE exchange_rates.per_usd IS DISTINCT FROM EXCLUDED.per_usd;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_exchange_rates_touch ON exchange_rates;
CREATE TRIGGER trg_exchange_rates_touch BEFORE INSERT OR UPDATE ON exchange_rates
  FOR EACH ROW EXECUTE FUNCTION public.fn_exchange_rates_touch();
DROP TRIGGER IF EXISTS trg_exchange_rates_audit ON exchange_rates;
CREATE TRIGGER trg_exchange_rates_audit AFTER INSERT OR UPDATE OR DELETE ON exchange_rates
  FOR EACH ROW EXECUTE FUNCTION public.fn_exchange_rates_audit();
DROP TRIGGER IF EXISTS trg_exchange_rates_sync_rule ON exchange_rates;
CREATE TRIGGER trg_exchange_rates_sync_rule AFTER INSERT OR UPDATE OF per_usd ON exchange_rates
  FOR EACH ROW EXECUTE FUNCTION public.fn_exchange_rates_sync_rule();
DROP TRIGGER IF EXISTS trg_system_rules_sync_rate ON system_rules;
CREATE TRIGGER trg_system_rules_sync_rate AFTER INSERT OR UPDATE OF value ON system_rules
  FOR EACH ROW EXECUTE FUNCTION public.fn_system_rules_sync_rate();

-- Seed: RWF from today's rule, then USD = 1. Adding KES or UGX later is one row.
INSERT INTO exchange_rates (currency, per_usd, minor_units, updated_by)
SELECT 'RWF',
       coalesce((SELECT fn_positive_numeric(value) FROM system_rules WHERE name = 'USD to RWF rate' LIMIT 1), 1300),
       0, 'migration 20261217100000'
ON CONFLICT (currency) DO NOTHING;
INSERT INTO exchange_rates (currency, per_usd, minor_units, updated_by)
VALUES ('USD', 1, 2, 'migration 20261217100000')
ON CONFLICT (currency) DO NOTHING;

-- ============================================================
-- 3. Booking columns: the charge fixed at hold time, and the refund split
-- ============================================================
DO $do$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bookings', 'api_sandbox_bookings'] LOOP
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS charge_currency text', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS charge_rate numeric', t);      -- charge currency per USD, fixed at hold time
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS charge_total numeric', t);     -- in the charge currency (major units)
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS charge_lines jsonb', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS refund_percent numeric', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS refund_reason_code text', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS refund_amount_usd numeric', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS refund_amount_charge numeric', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS refund_host_keeps_usd numeric', t);
  END LOOP;
END $do$;

DO $do$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'bookings_refund_percent_range') THEN
    ALTER TABLE bookings ADD CONSTRAINT bookings_refund_percent_range CHECK (refund_percent IS NULL OR refund_percent BETWEEN 0 AND 100);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_sandbox_refund_percent_range') THEN
    ALTER TABLE api_sandbox_bookings ADD CONSTRAINT api_sandbox_refund_percent_range CHECK (refund_percent IS NULL OR refund_percent BETWEEN 0 AND 100);
  END IF;
END $do$;

-- The new money fields are protected like the old ones (the service role and
-- the bypass flag may change them; a website login may not).
CREATE OR REPLACE FUNCTION public.fn_protect_booking_api_money_fields()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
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
  THEN
    RAISE EXCEPTION 'Direct modification of charge or refund fields on bookings is not permitted via the client';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_protect_booking_api_money_fields ON bookings;
CREATE TRIGGER trg_protect_booking_api_money_fields BEFORE UPDATE ON bookings
  FOR EACH ROW EXECUTE FUNCTION public.fn_protect_booking_api_money_fields();

-- ============================================================
-- 4. Cancellation policy per partner
-- ============================================================
CREATE TABLE IF NOT EXISTS api_cancellation_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id uuid NOT NULL REFERENCES api_partners(id) ON DELETE CASCADE,
  min_hours_before integer NOT NULL,       -- this row applies when the start is at least this many hours away
  visit_refund_pct numeric NOT NULL CHECK (visit_refund_pct BETWEEN 0 AND 100),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (partner_id, min_hours_before)
);
ALTER TABLE api_cancellation_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON api_cancellation_policies FROM anon, authenticated;

-- Kivu Ride (to be confirmed by the written agreement):
--   24 h or more before the start: 100 %; under 24 h: 50 %; after the start: 0 % (no row matches).
INSERT INTO api_cancellation_policies (partner_id, min_hours_before, visit_refund_pct)
SELECT p.id, v.h, v.pct
  FROM api_partners p
 CROSS JOIN (VALUES (24, 100::numeric), (0, 50::numeric)) AS v(h, pct)
 WHERE p.slug IN ('kivu-ride', 'kivuride')
ON CONFLICT (partner_id, min_hours_before) DO NOTHING;

-- Visit refund % for a cancellation. Host, operations, weather and failed payments always
-- refund 100 %. A partner with no policy rows keeps v1 behaviour: 100 %.
CREATE OR REPLACE FUNCTION public.fn_api_refund_percent(p_partner_id uuid, p_hours_before numeric, p_reason_code text)
RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE
    WHEN coalesce(p_reason_code, 'traveler') IN ('host', 'operations', 'weather', 'payment_failed') THEN 100
    WHEN NOT EXISTS (SELECT 1 FROM api_cancellation_policies WHERE partner_id = p_partner_id) THEN 100
    ELSE coalesce((SELECT visit_refund_pct FROM api_cancellation_policies
                    WHERE partner_id = p_partner_id AND min_hours_before <= p_hours_before
                    ORDER BY min_hours_before DESC LIMIT 1), 0)
  END;
$$;

-- ============================================================
-- 5. Payout ledger: partial reversal, and re-pricing after a guest change
-- ============================================================
ALTER TABLE payout_ledger ADD COLUMN IF NOT EXISTS refunded_share numeric(6,4) NOT NULL DEFAULT 0;
ALTER TABLE payout_ledger ADD COLUMN IF NOT EXISTS amounts_before_refund jsonb;

-- On cancel: refund_percent NULL or 100 reverses the whole row (as before);
-- 0 leaves it; anything between keeps only the share the traveler did not get back.
CREATE OR REPLACE FUNCTION public.fn_reverse_payout_ledger()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_pct numeric := coalesce(NEW.refund_percent, 100);
  v_keep numeric;
BEGIN
  BEGIN
    IF v_pct >= 100 THEN
      UPDATE payout_ledger SET status = 'reversed', reversed_at = now(), refunded_share = 1
       WHERE booking_id = NEW.id AND status = 'active';
    ELSIF v_pct > 0 THEN
      v_keep := 1 - v_pct / 100.0;
      UPDATE payout_ledger SET
        amounts_before_refund = jsonb_build_object(
          'gross_amount', gross_amount, 'platform_commission', platform_commission,
          'host_earning', host_earning, 'partner_earning', partner_earning,
          'guide_earning', guide_earning, 'institution_earning', institution_earning),
        gross_amount = round(gross_amount * v_keep, 2),
        platform_commission = round(platform_commission * v_keep, 2),
        host_earning = round(host_earning * v_keep, 2),
        partner_earning = round(partner_earning * v_keep, 2),
        guide_earning = round(guide_earning * v_keep, 2),
        institution_earning = round(institution_earning * v_keep, 2),
        refunded_share = round(v_pct / 100.0, 4)
       WHERE booking_id = NEW.id AND status = 'active' AND amounts_before_refund IS NULL;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'fn_reverse_payout_ledger failed for booking %: %', NEW.id, SQLERRM;
    INSERT INTO payout_ledger_errors (booking_id, step, error) VALUES (NEW.id, 'reverse', SQLERRM);
  END;
  RETURN NEW;
END $$;

-- After a guest change on a paid booking: same split as fn_write_payout_ledger,
-- on the new total, with the rates already stored on the row.
CREATE OR REPLACE FUNCTION public.fn_api_reprice_payout_ledger(p_booking_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_b bookings%ROWTYPE;
  v_l payout_ledger%ROWTYPE;
  v_gross numeric(10,2);
  v_commission numeric(10,2);
  v_remainder numeric(10,2);
  v_host numeric(10,2) := 0;
  v_partner numeric(10,2) := 0;
  v_guide numeric(10,2);
  v_inst numeric(10,2) := 0;
BEGIN
  SELECT * INTO v_b FROM bookings WHERE id = p_booking_id;
  SELECT * INTO v_l FROM payout_ledger WHERE booking_id = p_booking_id AND status = 'active' FOR UPDATE;
  IF NOT FOUND OR v_b.id IS NULL THEN RETURN; END IF;
  v_gross := coalesce(v_b.total_amount, 0);
  v_commission := round(v_gross * v_l.commission_rate, 2);
  v_remainder := v_gross - v_commission;
  v_guide := v_l.guide_earning;
  IF v_l.host_id IS NOT NULL THEN v_host := round(v_remainder * coalesce(v_l.host_share_rate, 0), 2); END IF;
  IF v_l.partner_id IS NOT NULL THEN v_partner := v_remainder - v_host; END IF;
  IF v_l.institution_id IS NOT NULL THEN
    v_inst := greatest(0, v_remainder - v_guide);      -- the guide's fixed fee does not change
  ELSIF v_l.guide_id IS NOT NULL AND v_l.partner_id IS NULL AND v_l.host_id IS NULL THEN
    v_guide := v_remainder;
  END IF;
  UPDATE payout_ledger SET gross_amount = v_gross, platform_commission = v_commission,
         host_earning = v_host, partner_earning = v_partner, guide_earning = v_guide, institution_earning = v_inst
   WHERE id = v_l.id;
END $$;

-- ============================================================
-- 6. Guest-count changes
-- ============================================================
CREATE TABLE IF NOT EXISTS booking_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  mode text NOT NULL CHECK (mode IN ('test', 'live')),
  booking_id uuid NOT NULL,                -- bookings.id (live) or api_sandbox_bookings.id (test)
  api_partner_id uuid NOT NULL REFERENCES api_partners(id) ON DELETE CASCADE,
  kind text NOT NULL DEFAULT 'guests' CHECK (kind IN ('guests')),
  old_guests integer NOT NULL,
  new_guests integer NOT NULL CHECK (new_guests BETWEEN 1 AND 50),
  new_subtotal numeric NOT NULL,
  new_service_fee numeric NOT NULL,
  new_total_usd numeric NOT NULL,
  amount_usd numeric NOT NULL,             -- new total − old total (negative: money back)
  charge_currency text,
  charge_rate numeric,
  new_charge_total numeric,
  amount_charge numeric,                   -- the difference in the charge currency
  new_charge_lines jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'expired', 'cancelled')),
  payment_reference text,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS booking_changes_one_pending ON booking_changes (booking_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS booking_changes_booking_idx ON booking_changes (booking_id, created_at DESC);
ALTER TABLE booking_changes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON booking_changes FROM anon, authenticated;

-- Applies a change (now, or once the difference is paid). Returns the change's status.
-- A change past its expiry is marked expired and the booking stays as it was.
CREATE OR REPLACE FUNCTION public.fn_api_apply_booking_change(p_change_id uuid, p_payment_reference text DEFAULT NULL)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  c booking_changes%ROWTYPE;
  n integer;
BEGIN
  SELECT * INTO c FROM booking_changes WHERE id = p_change_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'change % not found', p_change_id; END IF;
  IF c.status <> 'pending' THEN RETURN c.status; END IF;
  IF c.expires_at IS NOT NULL AND c.expires_at < now() THEN
    UPDATE booking_changes SET status = 'expired' WHERE id = c.id;
    RETURN 'expired';
  END IF;

  PERFORM set_config('app.bypass_financial_guard', 'true', true);
  IF c.mode = 'live' THEN
    UPDATE bookings SET guests = c.new_guests, subtotal = c.new_subtotal, service_fee = c.new_service_fee,
           total_amount = c.new_total_usd,
           charge_total = coalesce(c.new_charge_total, charge_total),
           charge_lines = coalesce(c.new_charge_lines, charge_lines),
           updated_at = now()
     WHERE id = c.booking_id AND api_partner_id = c.api_partner_id AND status IN ('pending', 'confirmed')
       AND guests = c.old_guests;
    GET DIAGNOSTICS n = ROW_COUNT;
    IF n = 1 THEN PERFORM fn_api_reprice_payout_ledger(c.booking_id); END IF;
  ELSE
    UPDATE api_sandbox_bookings SET guests = c.new_guests, subtotal = c.new_subtotal, service_fee = c.new_service_fee,
           total_amount = c.new_total_usd,
           charge_total = coalesce(c.new_charge_total, charge_total),
           charge_lines = coalesce(c.new_charge_lines, charge_lines),
           updated_at = now()
     WHERE id = c.booking_id AND api_partner_id = c.api_partner_id AND status IN ('pending', 'confirmed')
       AND guests = c.old_guests;
    GET DIAGNOSTICS n = ROW_COUNT;
  END IF;
  PERFORM set_config('app.bypass_financial_guard', 'false', true);

  IF n = 1 THEN
    UPDATE booking_changes SET status = 'applied', applied_at = now(),
           payment_reference = coalesce(p_payment_reference, payment_reference)
     WHERE id = c.id;
    RETURN 'applied';
  END IF;
  UPDATE booking_changes SET status = 'cancelled' WHERE id = c.id;
  RETURN 'cancelled';
END $$;

-- Holds and unpaid guest changes end after their 10 minutes. An unpaid change never
-- touches the booking: it simply stays as it was.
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
  UPDATE booking_changes SET status = 'expired'
   WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < now();
  RETURN n + m;
END $$;

-- Places taken: unpaid guest increases count until they end, like holds.
CREATE OR REPLACE FUNCTION public.fn_api_places_taken(p_kind text, p_id uuid, p_date date)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT CASE p_kind
    WHEN 'host' THEN (SELECT count(*)::int FROM bookings b WHERE b.host_id = p_id AND b.booking_date = p_date
                        AND b.status <> 'cancelled'
                        AND (b.payment_status = 'paid' OR b.hold_expires_at IS NULL OR b.hold_expires_at > now()))
    WHEN 'institution' THEN (SELECT coalesce(sum(b.guests), 0)::int FROM bookings b WHERE b.institution_id = p_id AND b.booking_date = p_date
                        AND b.status <> 'cancelled'
                        AND (b.payment_status = 'paid' OR b.hold_expires_at IS NULL OR b.hold_expires_at > now()))
                      + (SELECT coalesce(sum(greatest(c.new_guests - c.old_guests, 0)), 0)::int
                           FROM booking_changes c JOIN bookings b ON b.id = c.booking_id
                          WHERE c.mode = 'live' AND c.status = 'pending' AND c.expires_at > now()
                            AND b.institution_id = p_id AND b.booking_date = p_date AND b.status <> 'cancelled')
    ELSE 0 END;
$$;

-- ============================================================
-- 7. Webhook payload: the charge and the refund split
-- ============================================================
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
    'created_at', p_row->>'created_at',
    'updated_at', p_row->>'updated_at');
$$;

-- ============================================================
-- 8. Grants
-- ============================================================
DO $do$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['fn_api_refund_percent(uuid, numeric, text)', 'fn_api_reprice_payout_ledger(uuid)',
                           'fn_api_apply_booking_change(uuid, text)', 'fn_api_expire_holds()',
                           'fn_api_places_taken(text, uuid, date)', 'fn_api_booking_payload(jsonb, text)',
                           'fn_reverse_payout_ledger()', 'fn_exchange_rates_audit()', 'fn_exchange_rates_sync_rule()',
                           'fn_system_rules_sync_rate()', 'fn_protect_booking_api_money_fields()'] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', f);
  END LOOP;
END $do$;
