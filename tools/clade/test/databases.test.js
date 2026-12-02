import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifest } from "../lib/manifest.js";
import { loadCluster } from "../lib/cluster.js";
import { assertSingleWriter, resolveDatabaseUrls } from "../lib/databases.js";
import { createMigrationFile, findMigrationsDatabase } from "../lib/migrations.js";

function writeService(yaml) {
  const dir = mkdtempSync(join(tmpdir(), "clade-db-"));
  writeFileSync(join(dir, "service.yaml"), yaml);
  return dir;
}

function writeCluster(yaml) {
  const dir = mkdtempSync(join(tmpdir(), "clade-cluster-"));
  const file = join(dir, "cluster.yaml");
  writeFileSync(file, yaml);
  return file;
}

function service(name, databases) {
  return { name, databases };
}

test("loadManifest: databases с write и migrations", () => {
  const dir = writeService("type: plugin\ndatabases:\n  users:\n    access: write\n    migrations: db/migrations\n");
  const m = loadManifest(dir);
  assert.deepEqual(m.databases, { users: { access: "write", migrations: "db/migrations" } });
});

test("loadManifest: databases с read без migrations", () => {
  const dir = writeService("type: plugin\ndatabases:\n  users:\n    access: read\n");
  assert.deepEqual(loadManifest(dir).databases, { users: { access: "read" } });
});

test("loadManifest: databases без ключа — пустой объект", () => {
  const dir = writeService("type: plugin\n");
  assert.deepEqual(loadManifest(dir).databases, {});
});

test("loadManifest: неверный access — ошибка", () => {
  const dir = writeService("type: plugin\ndatabases:\n  users:\n    access: owner\n");
  assert.throws(() => loadManifest(dir), /access must be "write" or "read"/);
});

test("loadManifest: migrations не строка — ошибка", () => {
  const dir = writeService("type: plugin\ndatabases:\n  users:\n    access: write\n    migrations: 5\n");
  assert.throws(() => loadManifest(dir), /migrations must be a string/);
});

test("loadCluster: читает master и replicas", () => {
  const file = writeCluster(
    "databases:\n  users:\n    type: postgresql\n    master:\n      url_env: DB_URL\n    replicas:\n      - url_env: DB_RO1\n      - url_env: DB_RO2\n",
  );
  assert.deepEqual(loadCluster(file), {
    databases: {
      users: {
        type: "postgresql",
        master: { urlEnv: "DB_URL" },
        replicas: [{ urlEnv: "DB_RO1" }, { urlEnv: "DB_RO2" }],
      },
    },
  });
});

test("loadCluster: без master — ошибка", () => {
  const file = writeCluster("databases:\n  users:\n    type: postgresql\n    replicas: []\n");
  assert.throws(() => loadCluster(file), /master.url_env is required/);
});

test("loadCluster: неподдерживаемый type — ошибка", () => {
  const file = writeCluster("databases:\n  users:\n    type: mysql\n    master:\n      url_env: DB_URL\n");
  assert.throws(() => loadCluster(file), /unsupported type/);
});

test("assertSingleWriter: два писателя одной БД — ошибка", () => {
  assert.throws(
    () => assertSingleWriter([service("a", { users: { access: "write" } }), service("b", { users: { access: "write" } })]),
    /two writers/,
  );
});

test("assertSingleWriter: write + read — ок", () => {
  assert.doesNotThrow(() =>
    assertSingleWriter([service("a", { users: { access: "write" } }), service("b", { users: { access: "read" } })]),
  );
});

test("resolveDatabaseUrls: резолвит url_env из env-объекта", () => {
  const cluster = {
    databases: {
      users: {
        type: "postgresql",
        master: { urlEnv: "DB_URL" },
        replicas: [{ urlEnv: "DB_RO1" }],
      },
    },
  };
  assert.deepEqual(resolveDatabaseUrls(cluster, { DB_URL: "postgres://m", DB_RO1: "postgres://r1" }), {
    users: { type: "postgresql", master: "postgres://m", replicas: ["postgres://r1"] },
  });
});

test("findMigrationsDatabase: нет миграций — ошибка", () => {
  assert.throws(() => findMigrationsDatabase({ name: "x", databases: {} }), /has no migrations/);
});

test("findMigrationsDatabase: read-доступ — отказ", () => {
  assert.throws(
    () => findMigrationsDatabase({ name: "x", databases: { users: { access: "read", migrations: "db/migrations" } } }),
    /write owner only/,
  );
});

test("findMigrationsDatabase: write + migrations — ок", () => {
  const { dbName, decl } = findMigrationsDatabase({
    name: "x",
    databases: { users: { access: "write", migrations: "db/migrations" } },
  });
  assert.equal(dbName, "users");
  assert.equal(decl.migrations, "db/migrations");
});

test("createMigrationFile: создаёт файл по шаблону dbmate", () => {
  const dir = mkdtempSync(join(tmpdir(), "clade-mig-"));
  const file = createMigrationFile(dir, new Date("2026-12-02T10:20:30Z"));
  assert.match(file, /20261202102030_migration\.sql$/);
  assert.equal(readFileSync(file, "utf8"), "-- migrate:up\n\n\n-- migrate:down\n");
  assert.deepEqual(readdirSync(dir), ["20261202102030_migration.sql"]);
});
