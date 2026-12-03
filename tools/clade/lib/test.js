import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { S3Client, CreateBucketCommand, ListBucketsCommand } from "@aws-sdk/client-s3";
import { loadCluster } from "./cluster.js";
import { loadManifest } from "./manifest.js";
import { findMigrationsDatabase, migrationsDir, resolveMasterUrl, runDbMate } from "./migrations.js";

const S3_TEST_ENDPOINT = "http://127.0.0.1:9000";
const S3_TEST_USER = "minioadmin";
const S3_TEST_PASSWORD = "minioadmin";

const BASE_PORT = 55432;

export function generateTestFiles(clusterConfig) {
  const services = {};
  const env = {};
  const nodeNames = [];
  const s3Buckets = [];
  let port = BASE_PORT;

  const addNode = (dbName, role, urlEnv) => {
    const hostPort = port;
    port += 1;
    // sslmode=disable: dbmate negotiates SSL by default, and the throwaway
    // postgres:16 container runs with SSL off.
    env[urlEnv] = `postgres://test:test@127.0.0.1:${hostPort}/test?sslmode=disable`;
    services[`${dbName}-${role}`] = {
      image: "postgres:16",
      environment: { POSTGRES_USER: "test", POSTGRES_PASSWORD: "test", POSTGRES_DB: "test" },
      ports: [`${hostPort}:5432`],
      healthcheck: {
        test: ["CMD-SHELL", "pg_isready -U test"],
        interval: "1s",
        timeout: "3s",
        retries: 30,
      },
    };
    nodeNames.push(`${dbName}-${role}`);
  };

  for (const [dbName, db] of Object.entries(clusterConfig.databases ?? {})) {
    if (db.type === "postgresql") {
      addNode(dbName, "master", db.master.urlEnv);
      db.replicas.forEach((replica, index) => addNode(dbName, `replica-${index}`, replica.urlEnv));
    } else if (db.type === "s3") {
      s3Buckets.push(db.bucket);
      if (db.endpoint.kind === "env") env[db.endpoint.env] = S3_TEST_ENDPOINT;
      if (db.region.kind === "env") env[db.region.env] = "us-east-1";
      env[db.credentials.accessKeyIdEnv] = S3_TEST_USER;
      env[db.credentials.secretAccessKeyEnv] = S3_TEST_PASSWORD;
    }
  }

  // MinIO stopped publishing Docker images, so the test cluster uses S3Mock, a
  // small S3-compatible server; buckets are created by prepareS3 after startup.
  if (s3Buckets.length > 0) {
    services.s3mock = {
      image: "adobe/s3mock",
      ports: ["9000:9090"],
    };
  }

  return { compose: stringify({ services }), env, nodeNames, hasS3: s3Buckets.length > 0, s3Buckets: [...new Set(s3Buckets)] };
}

export function testEnvContent(envMap) {
  return `${Object.entries(envMap).map(([key, value]) => `${key}=${value}`).join("\n")}\n`;
}

export function collectServiceNames(servicesDir) {
  const root = resolve(servicesDir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "service.yaml")))
    .map((entry) => entry.name)
    .sort();
}

export function serviceHasMigrations(serviceDir) {
  const manifest = loadManifest(serviceDir);
  return Object.values(manifest.databases ?? {}).some((decl) => decl.migrations);
}

export function cleanupTestCluster(cwd) {
  const composeFile = join(cwd, "compose.test.generated.yaml");
  const envFile = join(cwd, "test.env");
  spawnSync("docker", ["compose", "-f", composeFile, "down", "-v"], { cwd, stdio: "ignore" });
  rmSync(composeFile, { force: true });
  rmSync(envFile, { force: true });
}

export async function runTests(options = {}) {
  const {
    names = [],
    keep = false,
    noDb = false,
    servicesDir = "services",
    cluster = "cluster.yaml",
    cwd = process.cwd(),
    processEnv = {},
    onChild,
  } = options;

  const resolvedServicesDir = resolve(cwd, servicesDir);
  const serviceNames = names.length ? names : collectServiceNames(resolvedServicesDir);

  const needsDatabases = serviceNames.some((name) => {
    const dir = join(resolvedServicesDir, name);
    return existsSync(dir) && Object.keys(loadManifest(dir).databases ?? {}).length > 0;
  });

  if (noDb || !needsDatabases) {
    return runNodeTests({ cwd, servicesDir: resolvedServicesDir, names: serviceNames, env: processEnv, onChild });
  }

  const dockerCheck = spawnSync("docker", ["compose", "version"], { encoding: "utf8", stdio: "ignore" });
  if (dockerCheck.error || dockerCheck.status !== 0) {
    throw new Error("docker is not available (clade test needs docker compose for databases)");
  }

  const clusterPath = resolve(cwd, cluster);
  const clusterConfig = loadCluster(clusterPath);
  const { compose, env, nodeNames, hasS3, s3Buckets } = generateTestFiles(clusterConfig);

  const composeFile = join(cwd, "compose.test.generated.yaml");
  const envFile = join(cwd, "test.env");
  writeFileSync(composeFile, compose, "utf8");
  writeFileSync(envFile, testEnvContent(env), "utf8");

  try {
    const up = spawnSync("docker", ["compose", "-f", composeFile, "up", "-d"], { cwd, stdio: "inherit" });
    if (up.status !== 0) {
      throw new Error("docker compose up failed");
    }

    for (const node of nodeNames) {
      await waitForNode(composeFile, node, cwd);
    }
    if (hasS3) {
      await prepareS3(s3Buckets);
    }

    for (const name of serviceNames) {
      const dir = join(resolvedServicesDir, name);
      if (!existsSync(dir) || !serviceHasMigrations(dir)) continue;
      upgradeServiceMigrations({ serviceDir: dir, cluster: clusterPath, env });
    }

    return await runNodeTests({
      cwd,
      servicesDir: resolvedServicesDir,
      names: serviceNames,
      env: { ...processEnv, ...env },
      onChild,
    });
  } finally {
    if (!keep) cleanupTestCluster(cwd);
  }
}

function upgradeServiceMigrations({ serviceDir, cluster, env }) {
  const manifest = loadManifest(serviceDir);
  const { dbName, decl } = findMigrationsDatabase(manifest);
  const clusterConfig = loadCluster(cluster);
  const url = resolveMasterUrl(clusterConfig, dbName, env);
  runDbMate({ migrationsDir: migrationsDir(serviceDir, decl), url, command: "up" });
}

async function waitForNode(composeFile, node, cwd) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const ready = spawnSync(
      "docker",
      ["compose", "-f", composeFile, "exec", "-T", node, "pg_isready", "-U", "test"],
      { encoding: "utf8" },
    );
    if (ready.status === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`postgres node "${node}" did not become ready in time`);
}

async function prepareS3(buckets) {
  const client = new S3Client({
    endpoint: S3_TEST_ENDPOINT,
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: S3_TEST_USER, secretAccessKey: S3_TEST_PASSWORD },
  });

  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      await client.send(new ListBucketsCommand({}));
      break;
    } catch (err) {
      if (attempt === 119) throw new Error(`s3mock did not become ready: ${err.message}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  for (const bucket of buckets) {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
  }
}

function collectTestFiles(servicesDir, names) {
  const files = [];
  const missing = [];
  for (const name of names) {
    const testDir = join(servicesDir, name, "test");
    const found = [];
    if (existsSync(testDir)) {
      for (const entry of readdirSync(testDir)) {
        if (entry.endsWith(".test.js")) found.push(join(testDir, entry));
      }
    }
    if (found.length === 0) missing.push(name);
    files.push(...found);
  }
  return { files, missing };
}

function runNodeTests({ cwd, servicesDir, names, env, onChild }) {
  const { files, missing } = collectTestFiles(servicesDir, names);
  if (files.length === 0) {
    const message =
      missing.length === 1
        ? `no test files found for ${missing[0]}`
        : `no test files found for: ${missing.join(", ")} (searched ${servicesDir}/*/test/*.test.js)`;
    console.error(message);
    return Promise.resolve(1);
  }

  const childEnv = { ...env };
  // If clade test itself runs under a test runner, the inherited NODE_TEST_CONTEXT
  // would make the inner node --test treat itself as a recursive run and skip the
  // files; strip it so the inner run is a fresh one.
  delete childEnv.NODE_TEST_CONTEXT;

  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", ...files], { cwd, stdio: "inherit", env: childEnv });
    if (onChild) onChild(child);
    child.on("error", () => resolve(1));
    child.on("exit", (code, signal) => resolve(signal ? 1 : code ?? 1));
  });
}
