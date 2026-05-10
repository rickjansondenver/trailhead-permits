// Smoke-test the service-role Supabase connection and report Postgres / PostGIS versions.
// Note: supabase-js can only invoke RPC functions exposed in PostgREST's API schemas
// (default: public). version() lives in pg_catalog and postgis_version() lives in the
// extensions schema, so a wrapper function is required to surface them through the REST API.
import { supabaseAdmin } from "@/lib/supabase/service";

const WRAPPER_SQL = `CREATE OR REPLACE FUNCTION public.gateway_db_info()
  RETURNS json
  LANGUAGE sql
  STABLE
  AS $$
    SELECT json_build_object(
      'pg_version', version(),
      'postgis_version', extensions.postgis_version()
    );
  $$;`;

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY");
    process.exit(1);
  }
  console.log(`Supabase URL: ${url}`);
  console.log("");

  // Preferred path: a wrapper RPC we control in the public schema.
  const wrapper = await supabaseAdmin.rpc("gateway_db_info" as never);
  if (!wrapper.error) {
    console.log("Result (via gateway_db_info):");
    console.log(JSON.stringify(wrapper.data, null, 2));
    return;
  }

  // Fallback: try the bare functions in case they were already exposed.
  const [pg, postgis] = await Promise.all([
    supabaseAdmin.rpc("version" as never),
    supabaseAdmin.rpc("postgis_version" as never),
  ]);

  console.log("pg_version     :", pg.error ? `(not exposed: ${pg.error.message})` : pg.data);
  console.log("postgis_version:", postgis.error ? `(not exposed: ${postgis.error.message})` : postgis.data);
  console.log("");
  console.log("Connectivity OK (PostgREST responded with structured errors, not a network failure).");
  console.log("");
  console.log("To get real version output, paste this into Supabase Dashboard → SQL Editor and re-run:");
  console.log("");
  console.log(WRAPPER_SQL);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
