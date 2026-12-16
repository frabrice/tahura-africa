-- Tahura security clean-up (KR-394), 16 Dec 2026.
-- Written against the LIVE database (policies read on 16 Dec), not the older files.
-- Rule of thumb used below: a guard only applies to app callers (auth.role() is
-- 'anon' or 'authenticated'); the service role, migrations and Operations pass.
-- Safe to run twice.

-- ============================================================
-- 0. Helper: is this an app caller (browser / PostgREST)?
-- ============================================================
CREATE OR REPLACE FUNCTION public.fn_is_app_caller()
RETURNS boolean LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT coalesce(auth.role(), '') IN ('anon', 'authenticated');
$$;

-- ============================================================
-- 1. portal_users: nobody can make themselves Operations
-- ============================================================
CREATE OR REPLACE FUNCTION public.fn_protect_portal_user_fields()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.fn_is_app_caller() OR public.is_active_ops_admin() THEN
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
    OR NEW.portal_type IS DISTINCT FROM OLD.portal_type
    OR NEW.is_active IS DISTINCT FROM OLD.is_active
    OR NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id
    OR NEW.email IS DISTINCT FROM OLD.email
    OR NEW.password_hash IS DISTINCT FROM OLD.password_hash
    OR NEW.user_id_code IS DISTINCT FROM OLD.user_id_code
    OR NEW.created_by IS DISTINCT FROM OLD.created_by
    OR NEW.has_mobility_fleet IS DISTINCT FROM OLD.has_mobility_fleet
    OR NEW.mobility_agreement_signed IS DISTINCT FROM OLD.mobility_agreement_signed
    OR NEW.mobility_agreement_date IS DISTINCT FROM OLD.mobility_agreement_date
  THEN
    RAISE EXCEPTION 'Only Operations can change the account type, status, login or agreement of a portal account';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_protect_portal_user_fields ON portal_users;
CREATE TRIGGER trg_protect_portal_user_fields BEFORE UPDATE ON portal_users
  FOR EACH ROW EXECUTE FUNCTION public.fn_protect_portal_user_fields();

-- ============================================================
-- 2. partner_hosts: share between 0 and 100; a host cannot change
--    their own share, partner, status or account link
-- ============================================================
ALTER TABLE partner_hosts DROP CONSTRAINT IF EXISTS partner_hosts_revenue_share_pct_check;
ALTER TABLE partner_hosts ADD CONSTRAINT partner_hosts_revenue_share_pct_check
  CHECK (revenue_share_pct IS NULL OR revenue_share_pct BETWEEN 0 AND 100);

CREATE OR REPLACE FUNCTION public.fn_protect_host_fields()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_is_partner boolean;
BEGIN
  IF NOT public.fn_is_app_caller() OR public.is_active_ops_admin() THEN
    RETURN NEW;
  END IF;

  -- The partner that owns this host (portal account) may set the share and status.
  v_is_partner := OLD.partner_id IN (SELECT id FROM portal_users WHERE auth_user_id = auth.uid() AND is_active);

  IF NEW.partner_id IS DISTINCT FROM OLD.partner_id
    OR NEW.created_by_portal_user IS DISTINCT FROM OLD.created_by_portal_user
    OR NEW.traveler_id IS DISTINCT FROM OLD.traveler_id
  THEN
    RAISE EXCEPTION 'Only Operations can move a host to another partner';
  END IF;

  -- Linking an account: only from empty to the caller (the claim flow).
  IF NEW.traveler_user_id IS DISTINCT FROM OLD.traveler_user_id
     AND NOT (OLD.traveler_user_id IS NULL AND NEW.traveler_user_id = auth.uid())
     AND NOT v_is_partner
  THEN
    RAISE EXCEPTION 'This host profile is linked to another account';
  END IF;

  IF NOT v_is_partner AND (
       NEW.revenue_share_pct IS DISTINCT FROM OLD.revenue_share_pct
    OR NEW.status IS DISTINCT FROM OLD.status
    OR NEW.email IS DISTINCT FROM OLD.email)
  THEN
    RAISE EXCEPTION 'Only the partner or Operations can change a host''s share, status or email';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_protect_host_fields ON partner_hosts;
CREATE TRIGGER trg_protect_host_fields BEFORE UPDATE ON partner_hosts
  FOR EACH ROW EXECUTE FUNCTION public.fn_protect_host_fields();

-- Drivers: their own profile, but not status, tier, rating or counters.
CREATE OR REPLACE FUNCTION public.fn_protect_driver_fields()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.fn_is_app_caller() OR public.is_active_ops_admin() THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status
    OR NEW.tier IS DISTINCT FROM OLD.tier
    OR NEW.rating IS DISTINCT FROM OLD.rating
    OR NEW.total_trips IS DISTINCT FROM OLD.total_trips
    OR NEW.total_kilometers IS DISTINCT FROM OLD.total_kilometers
    OR NEW.user_account_type IS DISTINCT FROM OLD.user_account_type
    OR NEW.portal_user_id IS DISTINCT FROM OLD.portal_user_id
    OR NEW.traveler_user_id IS DISTINCT FROM OLD.traveler_user_id
    OR NEW.license_number IS DISTINCT FROM OLD.license_number
    OR NEW.license_expiry IS DISTINCT FROM OLD.license_expiry
  THEN
    RAISE EXCEPTION 'Only Operations can change a driver''s status, tier, rating, licence or account';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_protect_driver_fields ON drivers;
CREATE TRIGGER trg_protect_driver_fields BEFORE UPDATE ON drivers
  FOR EACH ROW EXECUTE FUNCTION public.fn_protect_driver_fields();

-- ============================================================
-- 3. Guide tips: only Operations record them; only the guide,
--    the institution and Operations read them
-- ============================================================
DROP POLICY IF EXISTS "Anyone can create guide tips" ON guide_tips;
DROP POLICY IF EXISTS "Anyone can view guide tips" ON guide_tips;
DROP POLICY IF EXISTS ops_insert_guide_tips ON guide_tips;
DROP POLICY IF EXISTS own_or_ops_select_guide_tips ON guide_tips;
CREATE POLICY ops_insert_guide_tips ON guide_tips FOR INSERT TO authenticated
  WITH CHECK (public.is_active_ops_admin());
CREATE POLICY own_or_ops_select_guide_tips ON guide_tips FOR SELECT TO authenticated
  USING (public.is_active_ops_admin()
    OR guide_id IN (SELECT id FROM guides WHERE traveler_user_id = auth.uid())
    OR institution_id = auth.uid());
ALTER TABLE guide_tips DROP CONSTRAINT IF EXISTS guide_tips_amount_check;
ALTER TABLE guide_tips ADD CONSTRAINT guide_tips_amount_check CHECK (tip_amount >= 0);

-- ============================================================
-- 4. Custom quotes: only the partner, host or guide named on it
--    (or Operations) can create one, always as a draft
-- ============================================================
DROP POLICY IF EXISTS "Anyone can create custom quotes" ON custom_quotes;
DROP POLICY IF EXISTS owner_or_ops_insert_custom_quotes ON custom_quotes;
CREATE POLICY owner_or_ops_insert_custom_quotes ON custom_quotes FOR INSERT TO authenticated
  WITH CHECK (
    status = 'draft' AND (
      public.is_active_ops_admin()
      OR (created_by = 'partner' AND partner_id IN (SELECT id FROM portal_users WHERE auth_user_id = auth.uid() AND portal_type = 'partner' AND is_active))
      OR (created_by = 'host' AND host_id IN (SELECT id FROM partner_hosts WHERE traveler_user_id = auth.uid() AND status = 'active'))
      OR (created_by = 'guide' AND guide_id IN (SELECT id FROM guides WHERE traveler_user_id = auth.uid()))
    ));
ALTER TABLE custom_quotes DROP CONSTRAINT IF EXISTS custom_quotes_total_covers_net_check;
ALTER TABLE custom_quotes ADD CONSTRAINT custom_quotes_total_covers_net_check CHECK (client_total >= net_amount);

-- ============================================================
-- 5. Bookings
-- ============================================================
-- Booking programs are no longer public.
DROP POLICY IF EXISTS "Anon can view booking programs" ON booking_programs;

-- A traveler may only cancel their own pending or confirmed booking.
DROP POLICY IF EXISTS "Travelers can update cancellation fields" ON bookings;
DROP POLICY IF EXISTS "Traveler can cancel own booking" ON bookings;
CREATE POLICY "Traveler can cancel own booking" ON bookings FOR UPDATE TO authenticated
  USING (traveler_id = auth.uid() AND status IN ('pending', 'confirmed'))
  WITH CHECK (traveler_id = auth.uid() AND status = 'cancelled');

-- Status moves that make sense, for every app caller except Operations.
CREATE OR REPLACE FUNCTION public.fn_guard_booking_status()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT public.fn_is_app_caller() OR public.is_active_ops_admin() THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status IN ('cancelled', 'completed') THEN
      RAISE EXCEPTION 'A % booking cannot be changed', OLD.status;
    END IF;
    IF NEW.status IN ('confirmed', 'completed') AND NEW.payment_status <> 'paid' AND COALESCE(NEW.total_amount, 0) > 0 THEN
      RAISE EXCEPTION 'A booking can only be confirmed or completed once it is paid';
    END IF;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_booking_status ON bookings;
CREATE TRIGGER trg_guard_booking_status BEFORE UPDATE ON bookings
  FOR EACH ROW EXECUTE FUNCTION public.fn_guard_booking_status();

-- Booking numbers from a counter (7 digits, never clashes with the old 6-digit ones).
CREATE SEQUENCE IF NOT EXISTS booking_ref_seq START 1000001;
CREATE OR REPLACE FUNCTION public.fn_next_booking_ref()
RETURNS text LANGUAGE sql VOLATILE SET search_path = public AS $$
  SELECT 'BK-' || nextval('booking_ref_seq')::text;
$$;
ALTER TABLE bookings ALTER COLUMN booking_ref SET DEFAULT public.fn_next_booking_ref();
REVOKE ALL ON FUNCTION public.fn_next_booking_ref() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_next_booking_ref() TO service_role;

-- ============================================================
-- 6. Payments: one row per provider reference, and settling a
--    payment is one locked, retry-safe step
-- ============================================================
CREATE UNIQUE INDEX IF NOT EXISTS payments_pesapal_tracking_uniq ON payments (pesapal_order_tracking_id) WHERE pesapal_order_tracking_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_pesapal_merchant_ref_uniq ON payments (pesapal_merchant_reference) WHERE pesapal_merchant_reference IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_flutterwave_tx_ref_uniq ON payments (flutterwave_tx_ref) WHERE flutterwave_tx_ref IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_flutterwave_tx_id_uniq ON payments (flutterwave_transaction_id) WHERE flutterwave_transaction_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_intouch_request_uniq ON payments (intouch_request_id) WHERE intouch_request_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS payments_intouch_tx_uniq ON payments (intouch_transaction_id) WHERE intouch_transaction_id IS NOT NULL;

-- A paid booking whose payment arrives after it was cancelled needs a refund.
ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check
  CHECK (status IN ('pending', 'completed', 'failed', 'invalid', 'needs_refund'));
ALTER TABLE payments ADD COLUMN IF NOT EXISTS external_reference text;  -- e.g. Kivu Ride's payment reference
ALTER TABLE payments ADD COLUMN IF NOT EXISTS paid_amount numeric;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS paid_currency text;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS checkout_url text;      -- Pesapal / Flutterwave checkout link, reused on retry
CREATE UNIQUE INDEX IF NOT EXISTS payments_external_ref_uniq ON payments (provider, external_reference) WHERE external_reference IS NOT NULL;

-- Settle a payment: lock it, check the amount, mark it and its booking paid.
-- Calling it again changes nothing. Returns the resulting payment status.
CREATE OR REPLACE FUNCTION public.fn_settle_payment(
  p_payment_id uuid, p_provider_tx text, p_paid_amount numeric, p_paid_currency text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_pay payments%ROWTYPE;
  v_booking bookings%ROWTYPE;
BEGIN
  SELECT * INTO v_pay FROM payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment % not found', p_payment_id; END IF;
  IF v_pay.status IN ('completed', 'needs_refund') THEN RETURN v_pay.status; END IF;

  IF p_paid_amount IS NULL OR p_paid_amount + 0.5 < v_pay.amount
     OR upper(coalesce(p_paid_currency, '')) <> upper(v_pay.currency) THEN
    UPDATE payments SET status = 'invalid', paid_amount = p_paid_amount, paid_currency = p_paid_currency,
      updated_at = now() WHERE id = v_pay.id;
    RETURN 'invalid';
  END IF;

  SELECT * INTO v_booking FROM bookings WHERE id = v_pay.booking_id FOR UPDATE;
  IF FOUND AND v_booking.status = 'cancelled' THEN
    UPDATE payments SET status = 'needs_refund', paid_amount = p_paid_amount, paid_currency = p_paid_currency,
      updated_at = now() WHERE id = v_pay.id;
    RETURN 'needs_refund';
  END IF;

  UPDATE payments SET status = 'completed', paid_amount = p_paid_amount, paid_currency = p_paid_currency,
    updated_at = now(),
    intouch_transaction_id = CASE WHEN provider = 'intouch' THEN coalesce(p_provider_tx, intouch_transaction_id) ELSE intouch_transaction_id END,
    flutterwave_transaction_id = CASE WHEN provider = 'flutterwave' THEN coalesce(p_provider_tx, flutterwave_transaction_id) ELSE flutterwave_transaction_id END
  WHERE id = v_pay.id;

  IF v_booking.id IS NOT NULL AND v_booking.payment_status <> 'paid' THEN
    PERFORM set_config('app.bypass_financial_guard', 'true', true);
    UPDATE bookings SET payment_status = 'paid',
      status = CASE WHEN status = 'pending' THEN 'confirmed' ELSE status END,
      updated_at = now()
    WHERE id = v_booking.id;
    PERFORM set_config('app.bypass_financial_guard', 'false', true);
  END IF;
  RETURN 'completed';
END $$;

-- Mark a pending payment failed; never touches a paid booking.
CREATE OR REPLACE FUNCTION public.fn_fail_payment(p_payment_id uuid, p_status text DEFAULT 'failed')
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_pay payments%ROWTYPE;
BEGIN
  IF p_status NOT IN ('failed', 'invalid') THEN RAISE EXCEPTION 'bad status %', p_status; END IF;
  SELECT * INTO v_pay FROM payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'payment % not found', p_payment_id; END IF;
  IF v_pay.status <> 'pending' THEN RETURN v_pay.status; END IF;
  UPDATE payments SET status = p_status, updated_at = now() WHERE id = v_pay.id;
  PERFORM set_config('app.bypass_financial_guard', 'true', true);
  UPDATE bookings SET payment_status = 'failed', updated_at = now()
   WHERE id = v_pay.booking_id AND payment_status = 'pending'
     AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.booking_id = v_pay.booking_id AND p.status IN ('pending', 'completed') AND p.id <> v_pay.id);
  PERFORM set_config('app.bypass_financial_guard', 'false', true);
  RETURN p_status;
END $$;

REVOKE ALL ON FUNCTION public.fn_settle_payment(uuid, text, numeric, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_fail_payment(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_settle_payment(uuid, text, numeric, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.fn_fail_payment(uuid, text) TO service_role;

-- The payout ledger no longer hides its errors: they are kept for Operations.
CREATE TABLE IF NOT EXISTS payout_ledger_errors (
  id bigserial PRIMARY KEY,
  booking_id uuid,
  step text NOT NULL,
  error text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE payout_ledger_errors ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS ops_select_payout_ledger_errors ON payout_ledger_errors;
CREATE POLICY ops_select_payout_ledger_errors ON payout_ledger_errors FOR SELECT TO authenticated
  USING (public.is_active_ops_admin());

DO $do$
DECLARE v_def text;
BEGIN
  v_def := pg_get_functiondef('public.fn_write_payout_ledger()'::regprocedure);
  IF position('payout_ledger_errors' in v_def) = 0 THEN
    v_def := replace(v_def,
      $a$RAISE WARNING 'fn_write_payout_ledger failed for booking %: %', NEW.id, SQLERRM;$a$,
      $b$RAISE WARNING 'fn_write_payout_ledger failed for booking %: %', NEW.id, SQLERRM;
    INSERT INTO payout_ledger_errors (booking_id, step, error) VALUES (NEW.id, 'write', SQLERRM);$b$);
    EXECUTE v_def;
  END IF;
  v_def := pg_get_functiondef('public.fn_reverse_payout_ledger()'::regprocedure);
  IF position('payout_ledger_errors' in v_def) = 0 THEN
    v_def := replace(v_def,
      $a$RAISE WARNING 'fn_reverse_payout_ledger failed for booking %: %', NEW.id, SQLERRM;$a$,
      $b$RAISE WARNING 'fn_reverse_payout_ledger failed for booking %: %', NEW.id, SQLERRM;
    INSERT INTO payout_ledger_errors (booking_id, step, error) VALUES (NEW.id, 'reverse', SQLERRM);$b$);
    EXECUTE v_def;
  END IF;
END $do$;

-- ============================================================
-- 7. Withdrawals: fee and net worked out by the database, and two
--    requests at the same moment cannot both spend the balance
-- ============================================================
CREATE OR REPLACE FUNCTION public.fn_check_withdrawal_amount()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_available numeric;
BEGIN
  -- One request at a time per wallet owner.
  PERFORM pg_advisory_xact_lock(hashtext('withdrawal:' || coalesce(NEW.host_id, NEW.guide_id, NEW.partner_id)::text));

  IF public.fn_is_app_caller() THEN
    NEW.status := 'pending';
    NEW.fee := 2.50;  -- the standard withdrawal fee (column default)
    NEW.reviewed_at := NULL;
    NEW.reviewed_by := NULL;
  END IF;
  NEW.fee := coalesce(NEW.fee, 0);
  IF NEW.fee < 0 OR NEW.fee >= NEW.amount THEN
    RAISE EXCEPTION 'Withdrawal amount % must be more than the fee %', NEW.amount, NEW.fee;
  END IF;
  NEW.net_amount := NEW.amount - NEW.fee;

  IF NEW.host_id IS NOT NULL THEN
    v_available := fn_host_available_balance(NEW.host_id);
  ELSIF NEW.guide_id IS NOT NULL THEN
    v_available := fn_guide_available_balance(NEW.guide_id);
  ELSE
    v_available := fn_partner_available_balance(NEW.partner_id);
  END IF;

  IF NEW.amount > v_available THEN
    RAISE EXCEPTION 'Withdrawal amount % exceeds available balance %', NEW.amount, v_available;
  END IF;
  RETURN NEW;
END $$;

-- ============================================================
-- 8. Reviews: only a traveler with a finished booking, once
-- ============================================================
DROP POLICY IF EXISTS "Allow all to create reviews" ON reviews;
DROP POLICY IF EXISTS traveler_insert_own_review ON reviews;
CREATE POLICY traveler_insert_own_review ON reviews FOR INSERT TO authenticated
  WITH CHECK (EXISTS (
    SELECT 1 FROM bookings b
    WHERE b.id = reviews.booking_id AND b.traveler_id = auth.uid()
      AND b.item_id = reviews.listing_id
      AND (b.status = 'completed' OR (b.status = 'confirmed' AND b.booking_date <= current_date))));
CREATE UNIQUE INDEX IF NOT EXISTS reviews_booking_uniq ON reviews (booking_id) WHERE booking_id IS NOT NULL;

DROP POLICY IF EXISTS "Anon can create attraction reviews" ON attraction_reviews;
DROP POLICY IF EXISTS "Authenticated users can create attraction reviews" ON attraction_reviews;
DROP POLICY IF EXISTS traveler_insert_own_attraction_review ON attraction_reviews;
CREATE POLICY traveler_insert_own_attraction_review ON attraction_reviews FOR INSERT TO authenticated
  WITH CHECK (traveler_id = auth.uid() AND EXISTS (
    SELECT 1 FROM bookings b
    WHERE b.id = attraction_reviews.booking_id AND b.traveler_id = auth.uid()
      AND b.institution_id = attraction_reviews.institution_id
      AND (b.status = 'completed' OR (b.status = 'confirmed' AND b.booking_date <= current_date))));
CREATE UNIQUE INDEX IF NOT EXISTS attraction_reviews_booking_uniq ON attraction_reviews (booking_id) WHERE booking_id IS NOT NULL;

-- ============================================================
-- 9. Support: tickets and messages only from their owner or Operations
-- ============================================================
CREATE OR REPLACE FUNCTION public.fn_owns_ticket(p_ticket_id uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (
    SELECT 1 FROM support_tickets t
    WHERE t.id = p_ticket_id AND (
      t.created_by_auth_id = auth.uid()
      OR t.created_by_portal_id IN (SELECT id FROM portal_users WHERE auth_user_id = auth.uid())
      OR t.target_portal_id IN (SELECT id FROM portal_users WHERE auth_user_id = auth.uid())
      OR t.created_by_host_id IN (SELECT id FROM partner_hosts WHERE traveler_user_id = auth.uid())
      OR t.created_by_guide_id IN (SELECT id FROM guides WHERE traveler_user_id = auth.uid())));
$$;
REVOKE ALL ON FUNCTION public.fn_owns_ticket(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_owns_ticket(uuid) TO authenticated;

DROP POLICY IF EXISTS "Anyone can create support tickets" ON support_tickets;
DROP POLICY IF EXISTS "Travelers can create tickets" ON support_tickets;
DROP POLICY IF EXISTS owner_insert_support_tickets ON support_tickets;
CREATE POLICY owner_insert_support_tickets ON support_tickets FOR INSERT TO authenticated
  WITH CHECK (
    status = 'open' AND assigned_to IS NULL AND (
      public.is_active_ops_admin()
      OR created_by_auth_id = auth.uid()
      OR created_by_portal_id IN (SELECT id FROM portal_users WHERE auth_user_id = auth.uid())
      OR created_by_host_id IN (SELECT id FROM partner_hosts WHERE traveler_user_id = auth.uid())
      OR created_by_guide_id IN (SELECT id FROM guides WHERE traveler_user_id = auth.uid())));

DROP POLICY IF EXISTS "Anyone can create ticket messages" ON ticket_messages;
DROP POLICY IF EXISTS "Ticket participants can send messages" ON ticket_messages;
DROP POLICY IF EXISTS owner_or_ops_insert_ticket_messages ON ticket_messages;
CREATE POLICY owner_or_ops_insert_ticket_messages ON ticket_messages FOR INSERT TO authenticated
  WITH CHECK (
    public.is_active_ops_admin()
    OR (sender_type <> 'operations' AND public.fn_owns_ticket(ticket_id)));

-- ============================================================
-- 10. Audit log and notifications: no forged entries
-- ============================================================
DROP POLICY IF EXISTS authenticated_write_audit_log ON admin_audit_log;
DROP POLICY IF EXISTS ops_insert_admin_audit_log ON admin_audit_log;
CREATE POLICY ops_insert_admin_audit_log ON admin_audit_log FOR INSERT TO authenticated
  WITH CHECK (public.is_active_ops_admin());

DROP POLICY IF EXISTS authenticated_create_notifications ON notifications;
DROP POLICY IF EXISTS ops_or_host_create_notifications ON notifications;
CREATE POLICY ops_or_host_create_notifications ON notifications FOR INSERT TO authenticated
  WITH CHECK (
    public.is_active_ops_admin()
    -- a host telling their own partner about a new listing
    OR (type = 'host_listing_submitted'
        AND recipient_portal_user_id IN (SELECT partner_id FROM partner_hosts WHERE traveler_user_id = auth.uid())));

-- ============================================================
-- 11. Listing submissions: a host cannot approve their own
-- ============================================================
DROP POLICY IF EXISTS host_manage_own_listing_submissions ON listing_submissions;

-- ============================================================
-- 12. Storage: only the uploader or Operations can change or delete
--    listing and program images
-- ============================================================
DROP POLICY IF EXISTS "Allow deletes from listings bucket" ON storage.objects;
DROP POLICY IF EXISTS "Allow updates to listings bucket" ON storage.objects;
DROP POLICY IF EXISTS "Allow deletes of program images" ON storage.objects;
DROP POLICY IF EXISTS "Allow updates to program images" ON storage.objects;
DROP POLICY IF EXISTS owner_or_ops_change_listing_images ON storage.objects;
DROP POLICY IF EXISTS owner_or_ops_delete_listing_images ON storage.objects;
CREATE POLICY owner_or_ops_change_listing_images ON storage.objects FOR UPDATE TO authenticated
  USING (bucket_id IN ('listings', 'programs') AND (owner_id = auth.uid()::text OR public.is_active_ops_admin()))
  WITH CHECK (bucket_id IN ('listings', 'programs') AND (owner_id = auth.uid()::text OR public.is_active_ops_admin()));
CREATE POLICY owner_or_ops_delete_listing_images ON storage.objects FOR DELETE TO authenticated
  USING (bucket_id IN ('listings', 'programs') AND (owner_id = auth.uid()::text OR public.is_active_ops_admin()));

-- ============================================================
-- 13. Private details and lookups
-- ============================================================
-- Logged-out visitors no longer see host and guide emails or phone numbers.
DO $do$
DECLARE t text; v_cols text;
BEGIN
  FOREACH t IN ARRAY ARRAY['partner_hosts', 'guides'] LOOP
    SELECT string_agg(quote_ident(column_name), ', ') INTO v_cols
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = t AND column_name NOT IN ('email', 'phone');
    EXECUTE format('REVOKE SELECT ON public.%I FROM anon', t);
    EXECUTE format('GRANT SELECT (%s) ON public.%I TO anon', v_cols, t);
  END LOOP;
END $do$;

-- Email lookup: only Operations and active partners (adding a host).
CREATE OR REPLACE FUNCTION public.lookup_traveler_by_email(p_email text)
RETURNS TABLE(id uuid, full_name text) LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT (public.is_active_ops_admin() OR EXISTS (
      SELECT 1 FROM portal_users WHERE auth_user_id = auth.uid() AND portal_type = 'partner' AND is_active)) THEN
    RAISE EXCEPTION 'Not allowed';
  END IF;
  RETURN QUERY
    SELECT au.id, COALESCE(au.raw_user_meta_data->>'full_name', '')::text
      FROM auth.users au WHERE lower(au.email) = lower(trim(p_email)) LIMIT 1;
END $$;
REVOKE ALL ON FUNCTION public.lookup_traveler_by_email(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.lookup_traveler_by_email(text) TO authenticated;

-- Balances: not for logged-out visitors. Trigger functions are not callable directly.
REVOKE EXECUTE ON FUNCTION public.fn_host_available_balance(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_guide_available_balance(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_partner_available_balance(uuid) FROM PUBLIC, anon;
REVOKE EXECUTE ON FUNCTION public.fn_institution_available_balance(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_host_available_balance(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_guide_available_balance(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_partner_available_balance(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.fn_institution_available_balance(uuid) TO authenticated;

DO $do$
DECLARE f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['fn_check_attraction_has_guide()', 'fn_check_withdrawal_amount()', 'fn_draft_listings_on_host_delete()',
    'fn_log_payout_settings_change()', 'fn_reverse_payout_ledger()', 'fn_unpublish_attraction_if_no_guides()',
    'fn_write_payout_ledger()', 'update_admin_conversation_last_message()', 'update_conversation_last_message()',
    'fn_protect_portal_user_fields()', 'fn_protect_host_fields()', 'fn_protect_driver_fields()', 'fn_guard_booking_status()'] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION public.%s FROM PUBLIC, anon, authenticated', f);
  END LOOP;
END $do$;

-- mark_quote_paid only checks the booking is paid; it no longer needs to be public.
REVOKE EXECUTE ON FUNCTION public.mark_quote_paid(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_quote_paid(uuid, uuid) TO authenticated, service_role;

-- ============================================================
-- 14. Request limits used by the edge functions and the partner API
-- ============================================================
CREATE TABLE IF NOT EXISTS rate_limit_hits (
  bucket text NOT NULL,
  window_start timestamptz NOT NULL,
  hits integer NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket, window_start)
);
ALTER TABLE rate_limit_hits ENABLE ROW LEVEL SECURITY;  -- no policies: service role only

-- Counts one hit; returns true while the caller is under p_max hits per window.
CREATE OR REPLACE FUNCTION public.fn_rate_hit(p_bucket text, p_max integer, p_window_seconds integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_start timestamptz := to_timestamp(floor(extract(epoch FROM now()) / p_window_seconds) * p_window_seconds);
  v_hits integer;
BEGIN
  INSERT INTO rate_limit_hits (bucket, window_start, hits) VALUES (p_bucket, v_start, 1)
  ON CONFLICT (bucket, window_start) DO UPDATE SET hits = rate_limit_hits.hits + 1
  RETURNING hits INTO v_hits;
  IF random() < 0.01 THEN
    DELETE FROM rate_limit_hits WHERE window_start < now() - interval '1 day';
  END IF;
  RETURN v_hits <= p_max;
END $$;
REVOKE ALL ON FUNCTION public.fn_rate_hit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rate_hit(text, integer, integer) TO service_role;

-- ============================================================
-- 15. Email: the website may only email people Tahura already knows
-- ============================================================
CREATE OR REPLACE FUNCTION public.fn_is_known_email(p_email text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM auth.users WHERE lower(email) = lower(p_email))
      OR EXISTS (SELECT 1 FROM partner_hosts WHERE lower(email) = lower(p_email))
      OR EXISTS (SELECT 1 FROM guides WHERE lower(email) = lower(p_email))
      OR EXISTS (SELECT 1 FROM portal_users WHERE lower(email) = lower(p_email))
      OR EXISTS (SELECT 1 FROM bookings WHERE lower(traveler_email) = lower(p_email))
      OR EXISTS (SELECT 1 FROM support_tickets WHERE lower(created_by_email) = lower(p_email))
      OR EXISTS (SELECT 1 FROM host_guide_applications WHERE lower(email) = lower(p_email));
$$;
REVOKE ALL ON FUNCTION public.fn_is_known_email(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_is_known_email(text) TO service_role;

-- One exchange rate that Operations can change (USD prices charged in RWF).
INSERT INTO system_rules (id, category, name, description, value)
SELECT '12', 'financial', 'USD to RWF rate', 'Rwandan francs per US dollar, used for mobile money and card charges in RWF', '1300'
WHERE NOT EXISTS (SELECT 1 FROM system_rules WHERE name = 'USD to RWF rate');
