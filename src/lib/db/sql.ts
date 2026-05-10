// Direct Postgres client for SQL and PostGIS. Server-only. Use supabaseAdmin for table CRUD when RLS is desired.
import postgres from "postgres";

export const sql = postgres(process.env.DATABASE_URL ?? "", {
  prepare: false,        // Transaction pooler (PgBouncer) doesn't support prepared statements.
  max: 1,                // One connection per serverless instance.
  idle_timeout: 20,      // Close idle connections after 20s.
});
