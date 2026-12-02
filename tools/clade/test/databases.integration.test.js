import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { serve, migrationUpgrade, migrationDowngrade } from "clade-cli";
import { createDatabaseContext } from "../lib/databases.js";

const dsn = process.env.CLADE_TEST_DATABASE_URL;
const skip = dsn ? false : "CLADE_TEST_DATABASE_URL is not set";

const dbmateAvailable = (() => {
  if (!dsn) return false;
  return spawnSync("dbmate", ["--version"], { encoding: "utf8" }).status === 0;
})();
const migrationSkip = skip || (dbmateAvailable ? false : "dbmate is not installed");

function dbNameOf(url) {
  return new URL(url).pathname.replace(/^\//, "");
}

function dsnFor(url, dbName) {
  const parsed = new URL(url);
  parsed.pathname = `/${dbName}`;
  return parsed.toString();
}

function makeService({ access, migrations } = {}) {
  const root = mkdtempSync(join(tmpdir(), "clade-it-"));
  const serviceDir = join(root, "svc");
  mkdirSync(join(serviceDir, "src"), { recursive: true });

  const databasesYaml = migrations
    ? `databases:\n  testdb:\n    access: ${access}\n    migrations: ${migrations}\n`
    : `databases:\n  testdb:\n    access: ${access}\n`;

  writeFileSync(join(serviceDir, "service.yaml"), `type: plugin\n${databasesYaml}`);
  writeFileSync(join(serviceDir, "config.schema.json"), JSON.stringify({ type: "object" }));
  writeFileSync(
    join(serviceDir, "openapi.yaml"),
    `openapi: 3.1.0\npaths:\n  /ping:\n    post:\n      operationId: ping\n      responses:\n        "200":\n          content:\n            application/json:\n              schema:\n                type: object\n                required: [n, db]\n                properties:\n                  n: { type: integer }\n                  db: { type: string }\n`,
  );
  writeFileSync(
    join(serviceDir, "src", "handlers.js"),
    'export async function ping(ctx) {\n  const r = await ctx.db("testdb").query("SELECT 1 AS n, current_database() AS db");\n  return { n: Number(r.rows[0].n), db: r.rows[0].db };\n}\n',
  );

  return { root, serviceDir, clusterFile: join(root, "cluster.yaml") };
}

async function ping(app) {
  const res = await fetch(`http://127.0.0.1:${app.address().port}/svc/ping`, { method: "POST" });
  return { status: res.status, body: await res.json() };
}

test("ctx.db: write обращается к мастеру", { skip }, async () => {
  const { root, clusterFile } = makeService({ access: "write" });
  writeFileSync(clusterFile, "databases:\n  testdb:\n    type: postgresql\n    master:\n      url_env: TESTDB_URL\n");

  const app = await serve({
    names: ["svc"],
    servicesDir: root,
    port: 0,
    host: "127.0.0.1",
    env: "test",
    cluster: clusterFile,
    processEnv: { TESTDB_URL: dsn },
  });
  try {
    const { status, body } = await ping(app);
    assert.equal(status, 200);
    assert.equal(body.n, 1);
  } finally {
    await app.close();
  }
});

test("ctx.db: read ходит по репликам (round-robin)", { skip }, async () => {
  const ro1 = dbNameOf(dsn);
  const ro2 = `${ro1}_ro2`;
  const ro2dsn = dsnFor(dsn, ro2);

  const admin = new pg.Client({ connectionString: dsn });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${ro2}`).catch((err) => {
    if (!/already exists/.test(err.message)) throw err;
  });
  await admin.end();

  const { root, clusterFile } = makeService({ access: "read" });
  writeFileSync(
    clusterFile,
    "databases:\n  testdb:\n    type: postgresql\n    master:\n      url_env: TESTDB_URL\n    replicas:\n      - url_env: TESTDB_RO1\n      - url_env: TESTDB_RO2\n",
  );

  const app = await serve({
    names: ["svc"],
    servicesDir: root,
    port: 0,
    host: "127.0.0.1",
    env: "test",
    cluster: clusterFile,
    processEnv: { TESTDB_URL: dsn, TESTDB_RO1: dsn, TESTDB_RO2: ro2dsn },
  });
  try {
    const seen = new Set();
    for (let i = 0; i < 4; i += 1) {
      const { status, body } = await ping(app);
      assert.equal(status, 200);
      seen.add(body.db);
    }
    assert.deepEqual(seen, new Set([ro1, ro2]));
  } finally {
    await app.close();

    const cleanup = new pg.Client({ connectionString: dsn });
    await cleanup.connect();
    await cleanup.query(`DROP DATABASE IF EXISTS ${ro2} WITH (FORCE)`);
    await cleanup.end();
  }
});

test("ctx.db: read переживает падение реплики", { skip }, async () => {
  const { root, clusterFile } = makeService({ access: "read" });
  writeFileSync(
    clusterFile,
    "databases:\n  testdb:\n    type: postgresql\n    master:\n      url_env: TESTDB_URL\n    replicas:\n      - url_env: TESTDB_RO1\n      - url_env: TESTDB_RO2\n",
  );

  const app = await serve({
    names: ["svc"],
    servicesDir: root,
    port: 0,
    host: "127.0.0.1",
    env: "test",
    cluster: clusterFile,
    processEnv: { TESTDB_URL: dsn, TESTDB_RO1: "postgres://127.0.0.1:1/nope", TESTDB_RO2: dsn },
  });
  try {
    const { status, body } = await ping(app);
    assert.equal(status, 200);
    assert.equal(body.n, 1);
  } finally {
    await app.close();
  }
});

test("migrations: upgrade применяет, downgrade откатывает одну", { skip: migrationSkip }, async () => {
  const table = `clade_t_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const { root, serviceDir, clusterFile } = makeService({ access: "write", migrations: "db/migrations" });
  writeFileSync(clusterFile, "databases:\n  testdb:\n    type: postgresql\n    master:\n      url_env: TESTDB_URL\n");

  const migDir = join(serviceDir, "db", "migrations");
  mkdirSync(migDir, { recursive: true });
  writeFileSync(
    join(migDir, "20261201000000_create_table.sql"),
    `-- migrate:up\nCREATE TABLE ${table} (id integer);\n\n-- migrate:down\nDROP TABLE ${table};\n`,
  );

  // dbmate (Go lib/pq) negotiates SSL by default, so a local/CI Postgres without
  // SSL needs sslmode=disable; node-postgres does not, but accepts it too.
  const migrationDsn = disableSsl(dsn);

  const client = new pg.Client({ connectionString: dsn });
  await client.connect();
  try {
    migrationUpgrade({ serviceName: "svc", servicesDir: root, cluster: clusterFile, processEnv: { TESTDB_URL: migrationDsn } });
    const afterUp = await client.query("SELECT to_regclass($1) AS name", [table]);
    assert.equal(afterUp.rows[0].name, table);

    migrationDowngrade({ serviceName: "svc", servicesDir: root, cluster: clusterFile, processEnv: { TESTDB_URL: migrationDsn } });
    const afterDown = await client.query("SELECT to_regclass($1) AS name", [table]);
    assert.equal(afterDown.rows[0].name, null);
  } finally {
    await client.end();
  }
});

function disableSsl(url) {
  const parsed = new URL(url);
  parsed.searchParams.set("sslmode", "disable");
  return parsed.toString();
}

test("ctx.db (write) отдаёт настоящий pg.Pool, query работает, close закрывает", { skip }, async () => {
  const ctx = createDatabaseContext({
    services: [{ name: "svc", databases: { testdb: { access: "write" } } }],
    cluster: { databases: { testdb: { type: "postgresql", master: { urlEnv: "TESTDB_URL" }, replicas: [] } } },
    env: { TESTDB_URL: dsn },
  });

  const pool = ctx.db("svc", "testdb");
  assert.equal(typeof pool.query, "function");
  assert.equal(typeof pool.connect, "function");
  assert.equal(typeof pool.end, "function");

  const result = await pool.query("select 1 as n");
  assert.equal(Number(result.rows[0].n), 1);

  await ctx.close();
  await assert.rejects(pool.query("select 1"));
});
