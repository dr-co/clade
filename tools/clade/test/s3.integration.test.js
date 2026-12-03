import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
const repoNodeModules = fileURLToPath(new URL("../../../node_modules", import.meta.url));

const dockerOk = spawnSync("docker", ["compose", "version"], { stdio: "ignore" }).status === 0;
const skip = dockerOk ? false : "docker is not available";

test("clade test: S3 через MinIO (put/get/head/delete)", { skip }, async () => {
  const cwd = mkdtempSync(join(tmpdir(), "clade-s3-it-"));
  mkdirSync(join(cwd, "services", "svc", "src"), { recursive: true });
  mkdirSync(join(cwd, "services", "svc", "test"), { recursive: true });

  writeFileSync(
    join(cwd, "cluster.yaml"),
    `databases:
  avatars:
    type: s3
    endpoint:
      url_env: S3_ENDPOINT
    region:
      value: us-east-1
    bucket: avatars
    directory: prion/avatars/
    credentials:
      access_key_id: S3_ACCESS_KEY_ID
      secret_access_key: S3_SECRET_ACCESS_KEY
`,
  );
  writeFileSync(join(cwd, "services", "svc", "service.yaml"), "type: plugin\ndatabases:\n  avatars:\n    access: write\n");
  writeFileSync(join(cwd, "services", "svc", "config.schema.json"), JSON.stringify({ type: "object" }));
  writeFileSync(join(cwd, "services", "svc", "openapi.yaml"), "openapi: 3.1.0\npaths: {}\n");
  writeFileSync(join(cwd, "services", "svc", "src", "handlers.js"), "export {};\n");
  writeFileSync(
    join(cwd, "services", "svc", "test", "s3.test.js"),
    'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { writeFileSync } from "node:fs";\nimport { createDatabaseContext, loadCluster } from "clade-cli";\n\ntest("s3 put/get/head/delete", async () => {\n  const cluster = loadCluster("cluster.yaml");\n  const ctx = createDatabaseContext({\n    services: [{ name: "svc", databases: { avatars: { access: "write" } } }],\n    cluster,\n    env: process.env,\n  });\n  const s3 = ctx.db("svc", "avatars");\n  assert.equal(typeof s3.query, "undefined", "s3 handle must not be a pg pool");\n  assert.equal(typeof s3.put, "function");\n  assert.equal(typeof s3.get, "function");\n  assert.equal(typeof s3.head, "function");\n  assert.equal(typeof s3.delete, "function");\n\n  await s3.put("u1.jpg", Buffer.from([0xff, 0xd8, 0xff]), { contentType: "image/jpeg" });\n  const got = await s3.get("u1.jpg");\n  assert.deepEqual([...got.body], [0xff, 0xd8, 0xff]);\n  assert.equal(got.contentType, "image/jpeg");\n  const head = await s3.head("u1.jpg");\n  assert.equal(head.contentLength, 3);\n  await s3.delete("u1.jpg");\n  await assert.rejects(s3.get("u1.jpg"));\n  writeFileSync(process.env.TEST_MARKER, "ok");\n});\n',
  );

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
