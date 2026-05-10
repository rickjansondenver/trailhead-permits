// Smoke-test the direct Postgres connection (transaction pooler) and report PostgreSQL + PostGIS info.
import { sql } from "@/lib/db/sql";

type Row = {
  pg_version: string;
  postgis_version: string;
  db: string;
  role: string;
};

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }

  const rows = await sql<Row[]>`
    SELECT
      version()                       AS pg_version,
      extensions.postgis_version()    AS postgis_version,
      current_database()              AS db,
      current_user                    AS role
  `;

  const r = rows[0];
  console.log("pg_version     :", r.pg_version);
  console.log("postgis_version:", r.postgis_version);
  console.log("db             :", r.db);
  console.log("role           :", r.role);
}

main()
  .then(async () => {
    await sql.end({ timeout: 5 });
    process.exit(0);
  })
  .catch(async (err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("FAILED:", msg);
    await sql.end({ timeout: 5 }).catch(() => {});
    process.exit(1);
  });
