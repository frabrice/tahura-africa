/*
  # Operations can see which partner a booking came from

  Bookings made through the partner API (Kivu Ride today) carry `api_partner_id`.
  The `api_partners` table stays locked to the service role (it sits next to the
  key and webhook tables), so the Operations dashboard gets the partner names
  through this function instead: id, name and slug only, and only for an
  active Operations admin. Same pattern as `get_traveler_count()`.

  Safe to run twice.
*/

CREATE OR REPLACE FUNCTION public.ops_api_partner_names()
RETURNS TABLE (id uuid, name text, slug text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
STABLE
AS $$
BEGIN
  IF NOT public.is_active_ops_admin() THEN
    RAISE EXCEPTION 'Only operations admins can see partner names' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY SELECT p.id, p.name, p.slug FROM api_partners p ORDER BY p.name;
END;
$$;

REVOKE ALL ON FUNCTION public.ops_api_partner_names() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.ops_api_partner_names() TO authenticated;
