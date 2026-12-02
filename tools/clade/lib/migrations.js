import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function findMigrationsDatabase(manifest) {
  const entries = Object.entries(manifest.databases ?? {}).filter(([, decl]) => decl.migrations);
  if (entries.length === 0) {
    throw new Error(`service "${manifest.name}" has no migrations`);
  }
  if (entries.length > 1) {
    throw new Error(`service "${manifest.name}" declares migrations for multiple databases; not supported yet`);
  }

  const [dbName, decl] = entries[0];
  if (decl.access !== "write") {
    throw new Error(
      `service "${manifest.name}" has read access to database "${dbName}"; migrations are applied by the write owner only`,
    );
  }

  return { dbName, decl };
}

export function migrationsDir(serviceDir, decl) {
  return join(serviceDir, decl.migrations);
}

export function resolveMasterUrl(cluster, dbName, env = {}) {
  const db = cluster?.databases?.[dbName];
  if (!db) throw new Error(`database "${dbName}" is not defined in cluster.yaml`);
  const url = env[db.master.urlEnv];
  if (!url) throw new Error(`environment variable ${db.master.urlEnv} is not set`);
  return url;
}

export function createMigrationFile(dir, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
  const file = join(dir, `${stamp}_migration.sql`);
  writeFileSync(file, "-- migrate:up\n\n\n-- migrate:down\n", "utf8");
  return file;
}

export function runDbMate({ migrationsDir: dir, url, command }) {
  // The database URL is passed through DATABASE_URL, never as a CLI argument,
  // so a password embedded in the URL is not exposed in the process list.
  const result = spawnSync(
    "dbmate",
    [
      "--migrations-dir",
      dir,
      "--no-dump-schema",
      "--migration-lock",
      "--migration-lock-timeout",
      "0",
      command,
    ],
    {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: url },
    },
  );

  if (result.error) {
    throw new Error(`cannot run dbmate: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`dbmate ${command} failed${details ? `:\n${details}` : ""}`);
  }
  return result;
}
