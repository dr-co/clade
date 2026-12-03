import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { loadCluster } from "clade-cli";
import { createDatabaseContext, joinS3Key } from "clade-cli";
import { generateTestFiles } from "clade-cli";

function loadClusterString(yaml) {
  const dir = mkdtempSync(join(tmpdir(), "clade-s3-"));
  const file = join(dir, "cluster.yaml");
  writeFileSync(file, yaml);
  return loadCluster(file);
}

test("loadCluster: s3 с value и url_env", () => {
  const cluster = loadClusterString(`databases:
  avatars:
    type: s3
    endpoint:
      url_env: S3_ENDPOINT
    region:
      value: ru-central1
    bucket: backup
    directory: prion/avatars/
    credentials:
      access_key_id: S3_ACCESS_KEY_ID
      secret_access_key: S3_SECRET_ACCESS_KEY
`);
  const db = cluster.databases.avatars;
  assert.equal(db.type, "s3");
  assert.deepEqual(db.endpoint, { kind: "env", env: "S3_ENDPOINT" });
  assert.deepEqual(db.region, { kind: "value", value: "ru-central1" });
  assert.equal(db.bucket, "backup");
  assert.equal(db.directory, "prion/avatars/");
  assert.equal(db.credentials.accessKeyIdEnv, "S3_ACCESS_KEY_ID");
  assert.equal(db.credentials.secretAccessKeyEnv, "S3_SECRET_ACCESS_KEY");
});

test("loadCluster: directory обязан оканчиваться на /", () => {
  assert.throws(
    () =>
      loadClusterString(`databases:
  avatars:
    type: s3
    endpoint: { value: http://x }
    region: { value: us-east-1 }
    bucket: b
    directory: prion/avatars
    credentials:
      access_key_id: K
      secret_access_key: S
`),
    /directory/,
  );
});

test("loadCluster: неизвестный тип — ошибка", () => {
  assert.throws(
    () => loadClusterString("databases:\n  x:\n    type: mongodb\n"),
    /unsupported type/,
  );
});

test("createDatabaseContext: s3 не может иметь migrations", () => {
  const cluster = {
    databases: {
      avatars: {
        type: "s3",
        endpoint: { kind: "value", value: "http://x" },
        region: { kind: "value", value: "us-east-1" },
        bucket: "b",
        directory: "p/",
        credentials: { accessKeyIdEnv: "K", secretAccessKeyEnv: "S" },
      },
    },
  };
  assert.throws(
    () =>
      createDatabaseContext({
        services: [{ name: "svc", databases: { avatars: { access: "write", migrations: "db/migrations" } } }],
        cluster,
        env: { K: "k", S: "s" },
      }),
    /cannot have migrations/,
  );
});

test("joinS3Key: склейка directory + key", () => {
  assert.equal(joinS3Key("prion/avatars/", "u1.jpg"), "prion/avatars/u1.jpg");
});

test("joinS3Key: .. и абсолютный путь отклоняются", () => {
  assert.throws(() => joinS3Key("p/", "../x.jpg"), /\.\./);
  assert.throws(() => joinS3Key("p/", "a/../../x.jpg"), /\.\./);
  assert.throws(() => joinS3Key("p/", "/abs.jpg"), /absolute/);
  assert.throws(() => joinS3Key("p/", ""), /non-empty/);
});

test("generateTestFiles: s3 поднимает s3mock и ставит env", () => {
  const { compose, env, nodeNames, hasS3, s3Buckets } = generateTestFiles({
    databases: {
      avatars: {
        type: "s3",
        endpoint: { kind: "env", env: "S3_ENDPOINT" },
        region: { kind: "value", value: "ru-central1" },
        bucket: "backup",
        directory: "prion/avatars/",
        credentials: { accessKeyIdEnv: "S3_ACCESS_KEY_ID", secretAccessKeyEnv: "S3_SECRET_ACCESS_KEY" },
      },
    },
  });

  assert.equal(hasS3, true);
  assert.deepEqual(s3Buckets, ["backup"]);
  assert.deepEqual(nodeNames, []);
  assert.equal(env.S3_ENDPOINT, "http://127.0.0.1:9000");
  assert.equal(env.S3_ACCESS_KEY_ID, "minioadmin");
  assert.equal(env.S3_SECRET_ACCESS_KEY, "minioadmin");

  const parsed = parse(compose);
  assert.equal(parsed.services.s3mock.image, "adobe/s3mock");
  assert.deepEqual(parsed.services.s3mock.ports, ["9000:9090"]);
});
