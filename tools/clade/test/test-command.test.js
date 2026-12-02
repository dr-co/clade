import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { generateTestFiles, testEnvContent, collectServiceNames, serviceHasMigrations, runTests } from "clade-cli";

const cli = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
const repoNodeModules = fileURLToPath(new URL("../../../node_modules", import.meta.url));

test("generateTestFiles: master и реплики, порты с 55432", () => {
  const { compose, env, nodeNames } = generateTestFiles({
    databases: {
      users: {
        type: "postgresql",
        master: { urlEnv: "DB_USERS_URL" },
        replicas: [{ urlEnv: "DB_USERS_RO1_URL" }, { urlEnv: "DB_USERS_RO2_URL" }],
      },
    },
  });

  assert.deepEqual(nodeNames, ["users-master", "users-replica-0", "users-replica-1"]);
  assert.deepEqual(env, {
    DB_USERS_URL: "postgres://test:test@127.0.0.1:55432/test?sslmode=disable",
    DB_USERS_RO1_URL: "postgres://test:test@127.0.0.1:55433/test?sslmode=disable",
    DB_USERS_RO2_URL: "postgres://test:test@127.0.0.1:55434/test?sslmode=disable",
  });

  const parsed = parse(compose);
  assert.equal(parsed.services["users-master"].image, "postgres:16");
  assert.deepEqual(parsed.services["users-master"].ports, ["55432:5432"]);
  assert.deepEqual(parsed.services["users-master"].environment.POSTGRES_USER, "test");
  assert.deepEqual(parsed.services["users-replica-0"].ports, ["55433:5432"]);
});

test("generateTestFiles: порты продолжаются между базами", () => {
  const { env } = generateTestFiles({
    databases: {
      a: { type: "postgresql", master: { urlEnv: "DB_A_URL" }, replicas: [] },
      b: { type: "postgresql", master: { urlEnv: "DB_B_URL" }, replicas: [] },
    },
  });
  assert.equal(env.DB_A_URL, "postgres://test:test@127.0.0.1:55432/test?sslmode=disable");
  assert.equal(env.DB_B_URL, "postgres://test:test@127.0.0.1:55433/test?sslmode=disable");
});

test("testEnvContent: строка KEY=VALUE", () => {
  assert.equal(
    testEnvContent({ DB_URL: "postgres://x", OTHER: "y" }),
    "DB_URL=postgres://x\nOTHER=y\n",
  );
});

test("collectServiceNames: перечисляет сервисы", () => {
  const root = mkdtempSync(join(tmpdir(), "clade-testcmd-"));
  mkdirSync(join(root, "tickets"), { recursive: true });
  writeFileSync(join(root, "tickets", "service.yaml"), "type: plugin\n");
  mkdirSync(join(root, "empty"), { recursive: true }); // no service.yaml
  assert.deepEqual(collectServiceNames(root), ["tickets"]);
});

test("serviceHasMigrations: видит migrations в databases", () => {
  const dir = mkdtempSync(join(tmpdir(), "clade-testcmd-"));
  writeFileSync(join(dir, "service.yaml"), "type: plugin\ndatabases:\n  users:\n    access: write\n    migrations: db/migrations\n");
  assert.equal(serviceHasMigrations(dir), true);

  const dir2 = mkdtempSync(join(tmpdir(), "clade-testcmd-"));
  writeFileSync(join(dir2, "service.yaml"), "type: plugin\n");
  assert.equal(serviceHasMigrations(dir2), false);
});

test("runTests: сервис без БД не требует cluster.yaml и Docker", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "clade-testcmd-nodb-"));
  mkdirSync(join(cwd, "services", "svc", "test"), { recursive: true });
  writeFileSync(join(cwd, "services", "svc", "service.yaml"), "type: plugin\n");
  writeFileSync(join(cwd, "services", "svc", "test", "ok.test.js"), "import { test } from 'node:test';\ntest('ok', () => {});\n");

  // No cluster.yaml, no databases declared — must run without Docker.
  const code = await runTests({ names: ["svc"], servicesDir: "services", cwd, processEnv: { ...process.env } });
  assert.equal(code, 0);
});

test("runTests: пустой test/ → ненулевой код", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "clade-testcmd-empty-"));
  mkdirSync(join(cwd, "services", "svc", "test"), { recursive: true });
  writeFileSync(join(cwd, "services", "svc", "service.yaml"), "type: plugin\n");

  const code = await runTests({ names: ["svc"], servicesDir: "services", cwd, processEnv: { ...process.env } });
  assert.notEqual(code, 0);
});

const dockerOk = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;
const dbmateOk = spawnSync("dbmate", ["--version"], { stdio: "ignore" }).status === 0;
const integrationSkip = dockerOk && dbmateOk ? false : "docker or dbmate is not available";

test("clade test: полный цикл на временном кластере", { skip: integrationSkip }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "clade-testcmd-it-"));
  mkdirSync(join(cwd, "services", "svc", "src"), { recursive: true });
  mkdirSync(join(cwd, "services", "svc", "db", "migrations"), { recursive: true });
  mkdirSync(join(cwd, "services", "svc", "test"), { recursive: true });

  writeFileSync(
    join(cwd, "cluster.yaml"),
    "databases:\n  users:\n    type: postgresql\n    master:\n      url_env: DB_USERS_URL\n",
  );
  writeFileSync(
    join(cwd, "services", "svc", "service.yaml"),
    "type: plugin\ndatabases:\n  users:\n    access: write\n    migrations: db/migrations\n",
  );
  writeFileSync(join(cwd, "services", "svc", "config.schema.json"), JSON.stringify({ type: "object" }));
  writeFileSync(join(cwd, "services", "svc", "openapi.yaml"), "openapi: 3.1.0\npaths: {}\n");
  writeFileSync(join(cwd, "services", "svc", "src", "handlers.js"), "export {};\n");
  writeFileSync(
    join(cwd, "services", "svc", "db", "migrations", "20261201000000_init.sql"),
    "-- migrate:up\nCREATE TABLE it_users (id integer);\n\n-- migrate:down\nDROP TABLE it_users;\n",
  );
  writeFileSync(
    join(cwd, "services", "svc", "test", "db.test.js"),
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\nimport pg from "pg";\n\ntest("db up and migrated", async () => {\n  const url = process.env.DB_USERS_URL;\n  assert.match(url, /^postgres:\\/\\/test:test@127\\.0\\.0\\.1:55432\\/test/);\n  const client = new pg.Client({ connectionString: url });\n  await client.connect();\n  try {\n    const r = await client.query("SELECT to_regclass(\'it_users\') AS t");\n    assert.equal(r.rows[0].t, "it_users");\n  } finally { await client.end(); }\n  writeFileSync(process.env.TEST_MARKER, "ok");\n});\n',
  );

  // The throwaway cluster has no node_modules; link the repo's so the test can import pg.
  symlinkSync(repoNodeModules, join(cwd, "node_modules"), "dir");

  const marker = join(cwd, "marker.txt");
  const result = spawnSync(
    process.execPath,
    [cli, "test", "-n", "svc", "--services-dir", "services", "--cluster", "cluster.yaml"],
    { cwd, encoding: "utf8", env: { ...process.env, TEST_MARKER: marker } },
  );

  assert.equal(result.status, 0, `clade test failed:\n${result.stdout}\n${result.stderr}`);
  if (!existsSync(marker)) {
    assert.fail(`service test did not write the marker; stderr: ${result.stderr}\nstdout: ${result.stdout}`);
  }
  assert.equal(readFileSync(marker, "utf8"), "ok");
  assert.equal(existsSync(join(cwd, "compose.test.generated.yaml")), false, "generated compose should be removed");
  assert.equal(existsSync(join(cwd, "test.env")), false, "generated test.env should be removed");
});
