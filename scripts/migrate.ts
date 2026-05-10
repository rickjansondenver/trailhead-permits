// Lightweight SQL migration runner.
// - Reads .sql files from migrations/ in lexical order.
// - Tracks applied migrations in _migrations (filename UNIQUE + sha256).
// - Refuses to proceed if an already-applied file's checksum has drifted on disk.
// - Each pending file runs in its own transaction.
// - --status lists applied / pending without running anything.

import postgres from "postgres";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const DEFAULT_MIGRATIONS_DIR = path.resolve(process.cwd(), "migrations");
const DEFAULT_TABLE = "_migrations";

type MigFile = { filename: string; content: string; sha256: string };
type MigRow = { filename: string; sha256: string; applied_at: Date };

export type RunResult = {
  applied: string[];
  alreadyApplied: string[];
};

export type StatusEntry = {
  filename: string;
  state: "applied" | "pending" | "missing";
  sha256: string;
  appliedAt: Date | null;
};

export type RunOptions = {
  sql: postgres.Sql;
  dir?: string;
  table?: string;
};

function listFiles(dir: string): MigFile[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((filename) => {
      const content = readFileSync(path.join(dir, filename), "utf8");
      const sha256 = createHash("sha256").update(content).digest("hex");
      return { filename, content, sha256 };
    });
}

async function ensureMigTable(sql: postgres.Sql, table: string): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS ${sql(table)} (
      id          bigserial PRIMARY KEY,
      filename    text NOT NULL UNIQUE,
      sha256      text NOT NULL,
      applied_at  timestamptz NOT NULL DEFAULT now()
    )
  `;
}

function detectDrift(files: MigFile[], applied: Map<string, string>): string[] {
  const drifted: string[] = [];
  for (const f of files) {
    const a = applied.get(f.filename);
    if (a && a !== f.sha256) {
      drifted.push(`${f.filename}: applied=${a.slice(0, 12)}... vs disk=${f.sha256.slice(0, 12)}...`);
    }
  }
  return drifted;
}

export async function listStatus(opts: RunOptions): Promise<StatusEntry[]> {
  const dir = opts.dir ?? DEFAULT_MIGRATIONS_DIR;
  const table = opts.table ?? DEFAULT_TABLE;
  await ensureMigTable(opts.sql, table);

  const files = listFiles(dir);
  const rows = await opts.sql<MigRow[]>`
    SELECT filename, sha256, applied_at FROM ${opts.sql(table)} ORDER BY filename
  `;
  const appliedMap = new Map(rows.map((r) => [r.filename, r]));

  const status: StatusEntry[] = files.map((f) => {
    const a = appliedMap.get(f.filename);
    return a
      ? { filename: f.filename, state: "applied" as const, sha256: a.sha256, appliedAt: a.applied_at }
      : { filename: f.filename, state: "pending" as const, sha256: f.sha256, appliedAt: null };
  });

  // Surface applied entries whose file is no longer on disk.
  const onDisk = new Set(files.map((f) => f.filename));
  for (const r of rows) {
    if (!onDisk.has(r.filename)) {
      status.push({
        filename: r.filename,
        state: "missing",
        sha256: r.sha256,
        appliedAt: r.applied_at,
      });
    }
  }
  return status;
}

export async function runMigrations(opts: RunOptions): Promise<RunResult> {
  const dir = opts.dir ?? DEFAULT_MIGRATIONS_DIR;
  const table = opts.table ?? DEFAULT_TABLE;
  await ensureMigTable(opts.sql, table);

  const files = listFiles(dir);
  const rows = await opts.sql<{ filename: string; sha256: string }[]>`
    SELECT filename, sha256 FROM ${opts.sql(table)}
  `;
  const appliedMap = new Map(rows.map((r) => [r.filename, r.sha256]));

  const drifted = detectDrift(files, appliedMap);
  if (drifted.length > 0) {
    throw new Error(
      `Migration checksum drift detected on already-applied files:\n  ${drifted.join("\n  ")}\n` +
      `Refusing to proceed. A previously-applied migration has been edited; investigate before re-running.`,
    );
  }

  const pending = files.filter((f) => !appliedMap.has(f.filename));
  const alreadyApplied = files.filter((f) => appliedMap.has(f.filename)).map((f) => f.filename);
  const appliedNow: string[] = [];

  for (const f of pending) {
    console.log(`→ Applying ${f.filename}...`);
    await opts.sql.begin(async (tx) => {
      await tx.unsafe(f.content);
      await tx`INSERT INTO ${tx(table)} (filename, sha256) VALUES (${f.filename}, ${f.sha256})`;
    });
    console.log(`  ✓ ${f.filename}`);
    appliedNow.push(f.filename);
  }

  return { applied: appliedNow, alreadyApplied };
}

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const isStatus = process.argv.includes("--status");
  const sql = postgres(databaseUrl, {
    prepare: false,
    max: 1,
    idle_timeout: 5,
    onnotice: () => {}, // Silence "X already exists, skipping" noise from IF NOT EXISTS / DROP IF EXISTS.
  });

  try {
    if (isStatus) {
      const status = await listStatus({ sql });
      console.log("Migration status:\n");
      for (const s of status) {
        const tag =
          s.state === "applied" ? "[APPLIED]" :
          s.state === "pending" ? "[PENDING]" :
          "[MISSING]";
        const meta = s.appliedAt
          ? `${s.appliedAt.toISOString()}, sha ${s.sha256.slice(0, 8)}...`
          : `sha ${s.sha256.slice(0, 8)}...`;
        console.log(`  ${tag}  ${s.filename}  (${meta})`);
      }
    } else {
      const r = await runMigrations({ sql });
      if (r.applied.length === 0) {
        console.log(`No pending migrations. (${r.alreadyApplied.length} already applied)`);
      } else {
        console.log(`\nApplied ${r.applied.length} migration(s).`);
      }
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}

// Only run as a CLI when invoked directly (not when imported by tests).
if (!process.env.VITEST) {
  main().catch((err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("FAILED:", msg);
    process.exit(1);
  });
}
