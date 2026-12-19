-- =====================================================================
-- Viewer Role & Per-Client Assignment Migration
--   - ClientLedger (Billing/Clients/Matrix): Assigned clients only, READ-ONLY
--   - GSTR (Monthly, QRMP, Composition, Master): FULL ACCESS for both users
-- =====================================================================
-- HOW TO RUN:
-- 1. Open Supabase Dashboard -> SQL Editor -> New Query
-- 2. Paste this entire file and click "Run"
-- 3. Create Ramu's login in Supabase Dashboard -> Authentication -> Users
--    (e.g. ramu@yourdomain.com with a password)
-- 4. Set Ramu's role to 'viewer' using app_metadata (run this query
--    replacing the email with Ramu's real login email):
--
--      UPDATE auth.users
--      SET raw_app_meta_data = COALESCE(raw_app_meta_data, '{}'::jsonb) || '{"role": "viewer"}'::jsonb,
--          raw_user_meta_data = COALESCE(raw_user_meta_data, '{}'::jsonb) || '{"full_name": "Ramu"}'::jsonb
--      WHERE lower(email) = lower('ramu@yourdomain.com');
--
-- 5. Log in as Admin in the app -> Settings menu -> "Assign Clients (Viewer)"
--    -> enter Ramu's email -> tick the ClientLedger clients to share (read-only)
--    -> click "Save Assignments".
-- =====================================================================

-- 1. Helper functions for role and email lookup from JWT
CREATE OR REPLACE FUNCTION public.current_user_role()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT lower(COALESCE(
    auth.jwt() -> 'app_metadata' ->> 'role',
    auth.jwt() -> 'user_metadata' ->> 'role',
    ''
  ));
$$;

CREATE OR REPLACE FUNCTION public.current_user_email()
RETURNS text
LANGUAGE sql
STABLE
AS $$
  SELECT lower(COALESCE(auth.jwt() ->> 'email', ''));
$$;

-- 2. Client Assignment mapping table (controls ClientLedger read-only visibility)
CREATE TABLE IF NOT EXISTS public.client_assignments (
  id TEXT PRIMARY KEY,
  viewer_email TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('clientledger', 'gst_monthly', 'gst_qrmp', 'gst_composition')),
  client_id TEXT NOT NULL,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT timezone('utc'::text, now()) NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_client_assignments_unique
  ON public.client_assignments (lower(viewer_email), scope, client_id);

CREATE INDEX IF NOT EXISTS idx_client_assignments_viewer_scope
  ON public.client_assignments (lower(viewer_email), scope);

ALTER TABLE public.client_assignments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admin manages client_assignments" ON public.client_assignments;
CREATE POLICY "Admin manages client_assignments"
ON public.client_assignments
FOR ALL
TO authenticated
USING (public.current_user_role() = 'admin')
WITH CHECK (public.current_user_role() = 'admin');

DROP POLICY IF EXISTS "Viewer reads own client_assignments" ON public.client_assignments;
CREATE POLICY "Viewer reads own client_assignments"
ON public.client_assignments
FOR SELECT
TO authenticated
USING (
  public.current_user_role() = 'viewer'
  AND lower(viewer_email) = public.current_user_email()
);

-- 3. Secure RPC for ClientLedger data (Viewer receives ONLY assigned clients,
--    ZERO expenses/salaries, and safe settings without Supabase keys)
CREATE OR REPLACE FUNCTION public.get_viewer_clientledger_data()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text;
  v_email text;
  v_raw jsonb;
  v_clients jsonb;
  v_settings jsonb;
BEGIN
  v_role := public.current_user_role();
  v_email := public.current_user_email();

  IF v_role NOT IN ('viewer', 'admin') THEN
    RAISE EXCEPTION 'Not authorized';
  END IF;

  SELECT data INTO v_raw
  FROM public.clientledger_data
  WHERE id = 'main_store';

  IF v_raw IS NULL THEN
    RETURN jsonb_build_object(
      'clients', '[]'::jsonb,
      'expenses', '[]'::jsonb,
      'settings', '{}'::jsonb,
      'lastModified', 0,
      'version', 1
    );
  END IF;

  IF v_role = 'viewer' THEN
    SELECT COALESCE(jsonb_agg(c), '[]'::jsonb)
    INTO v_clients
    FROM jsonb_array_elements(COALESCE(v_raw->'clients', '[]'::jsonb)) AS c
    WHERE EXISTS (
      SELECT 1
      FROM public.client_assignments a
      WHERE lower(a.viewer_email) = v_email
        AND a.scope = 'clientledger'
        AND a.client_id = (c->>'id')
    );
  ELSE
    v_clients := COALESCE(v_raw->'clients', '[]'::jsonb);
  END IF;

  -- Strip sensitive config keys from settings
  v_settings := COALESCE(v_raw->'settings', '{}'::jsonb) - 'supabaseKey' - 'supabaseUrl';

  RETURN jsonb_build_object(
    'clients', v_clients,
    'expenses', '[]'::jsonb,
    'settings', v_settings,
    'lastModified', COALESCE(v_raw->'lastModified', '0'::jsonb),
    'version', COALESCE(v_raw->'version', '1'::jsonb)
  );
END;
$$;

REVOKE ALL ON FUNCTION public.get_viewer_clientledger_data() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.get_viewer_clientledger_data() FROM anon;
GRANT EXECUTE ON FUNCTION public.get_viewer_clientledger_data() TO authenticated;

-- 3b. Admin-only RPC to populate the Viewer Login Email dropdown
--     Lists all Supabase Auth users with role = 'viewer' (plus any email already in client_assignments)
CREATE OR REPLACE FUNCTION public.list_viewer_users()
RETURNS TABLE (email text, full_name text, role text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, auth
AS $$
BEGIN
  IF public.current_user_role() <> 'admin' THEN
    RAISE EXCEPTION 'Admin access required';
  END IF;

  RETURN QUERY
  WITH auth_viewers AS (
    SELECT
      lower(u.email) AS email,
      COALESCE(
        NULLIF(trim(u.raw_user_meta_data ->> 'full_name'), ''),
        NULLIF(trim(u.raw_user_meta_data ->> 'name'), ''),
        split_part(u.email, '@', 1)
      ) AS full_name,
      lower(COALESCE(
        u.raw_app_meta_data ->> 'role',
        u.raw_user_meta_data ->> 'role',
        ''
      )) AS role
    FROM auth.users u
    WHERE u.email IS NOT NULL
      AND u.deleted_at IS NULL
      AND lower(COALESCE(
        u.raw_app_meta_data ->> 'role',
        u.raw_user_meta_data ->> 'role',
        ''
      )) = 'viewer'
  ),
  assigned_emails AS (
    SELECT DISTINCT
      lower(a.viewer_email) AS email,
      split_part(lower(a.viewer_email), '@', 1) AS full_name,
      'viewer'::text AS role
    FROM public.client_assignments a
    WHERE a.viewer_email IS NOT NULL AND trim(a.viewer_email) <> ''
  )
  SELECT av.email, av.full_name, av.role FROM auth_viewers av
  UNION
  SELECT ae.email, ae.full_name, ae.role FROM assigned_emails ae
  WHERE NOT EXISTS (SELECT 1 FROM auth_viewers av2 WHERE av2.email = ae.email)
  ORDER BY 1;
END;
$$;

REVOKE ALL ON FUNCTION public.list_viewer_users() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.list_viewer_users() FROM anon;
GRANT EXECUTE ON FUNCTION public.list_viewer_users() TO authenticated;

-- 4. Keep clientledger_data strictly Admin-only
DROP POLICY IF EXISTS "Admin only clientledger_data" ON public.clientledger_data;
CREATE POLICY "Admin only clientledger_data"
ON public.clientledger_data
FOR ALL
TO authenticated
USING (public.current_user_role() = 'admin')
WITH CHECK (public.current_user_role() = 'admin');

-- 5. GSTR FULL ACCESS for admin, gstr, AND viewer users
DROP POLICY IF EXISTS "Authenticated GSTR access brt_app_state" ON public.brt_app_state;
CREATE POLICY "Authenticated GSTR access brt_app_state"
ON public.brt_app_state
FOR ALL
TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

-- Monthly Clients & Filings
DROP POLICY IF EXISTS "Viewer select assigned gst_monthly_clients" ON public.gst_monthly_clients;
DROP POLICY IF EXISTS "Allow anon all gst_monthly_clients" ON public.gst_monthly_clients;
CREATE POLICY "Allow anon all gst_monthly_clients"
ON public.gst_monthly_clients FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

DROP POLICY IF EXISTS "Viewer select assigned gst_monthly_filings" ON public.gst_monthly_filings;
DROP POLICY IF EXISTS "Allow anon all gst_monthly_filings" ON public.gst_monthly_filings;
CREATE POLICY "Allow anon all gst_monthly_filings"
ON public.gst_monthly_filings FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

-- QRMP Clients & Filings
DROP POLICY IF EXISTS "Viewer select assigned gst_qrmp_clients" ON public.gst_qrmp_clients;
DROP POLICY IF EXISTS "Allow anon all gst_qrmp_clients" ON public.gst_qrmp_clients;
CREATE POLICY "Allow anon all gst_qrmp_clients"
ON public.gst_qrmp_clients FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

DROP POLICY IF EXISTS "Viewer select assigned gst_qrmp_filings" ON public.gst_qrmp_filings;
DROP POLICY IF EXISTS "Allow anon all gst_qrmp_filings" ON public.gst_qrmp_filings;
CREATE POLICY "Allow anon all gst_qrmp_filings"
ON public.gst_qrmp_filings FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

-- Composition Clients & Filings
DROP POLICY IF EXISTS "Viewer select assigned gst_composition_clients" ON public.gst_composition_clients;
DROP POLICY IF EXISTS "Allow anon all gst_composition_clients" ON public.gst_composition_clients;
CREATE POLICY "Allow anon all gst_composition_clients"
ON public.gst_composition_clients FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

DROP POLICY IF EXISTS "Viewer select assigned gst_composition_filings" ON public.gst_composition_filings;
DROP POLICY IF EXISTS "Allow anon all gst_composition_filings" ON public.gst_composition_filings;
CREATE POLICY "Allow anon all gst_composition_filings"
ON public.gst_composition_filings FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

-- Period Metadata Tables
DROP POLICY IF EXISTS "Viewer select gst_period_config" ON public.gst_period_config;
DROP POLICY IF EXISTS "Allow anon all gst_period_config" ON public.gst_period_config;
CREATE POLICY "Allow anon all gst_period_config"
ON public.gst_period_config FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

DROP POLICY IF EXISTS "Viewer select gst_months" ON public.gst_months;
DROP POLICY IF EXISTS "Allow anon all gst_months" ON public.gst_months;
CREATE POLICY "Allow anon all gst_months"
ON public.gst_months FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

DROP POLICY IF EXISTS "Viewer select gst_qrmp_quarters" ON public.gst_qrmp_quarters;
DROP POLICY IF EXISTS "Allow anon all gst_qrmp_quarters" ON public.gst_qrmp_quarters;
CREATE POLICY "Allow anon all gst_qrmp_quarters"
ON public.gst_qrmp_quarters FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

DROP POLICY IF EXISTS "Viewer select gst_composition_quarters" ON public.gst_composition_quarters;
DROP POLICY IF EXISTS "Allow anon all gst_composition_quarters" ON public.gst_composition_quarters;
CREATE POLICY "Allow anon all gst_composition_quarters"
ON public.gst_composition_quarters FOR ALL TO authenticated
USING (public.current_user_role() IN ('admin', 'gstr', 'viewer'))
WITH CHECK (public.current_user_role() IN ('admin', 'gstr', 'viewer'));

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.client_assignments TO authenticated;

-- Enable realtime on client_assignments (optional)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.client_assignments;
  END IF;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

-- Immediately refresh Supabase PostgREST API schema cache
NOTIFY pgrst, 'reload schema';
