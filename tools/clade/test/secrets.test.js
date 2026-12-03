import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadManifest } from "../lib/manifest.js";
import { serve } from "clade-cli";

function writeManifest(yaml) {
  const dir = mkdtempSync(join(tmpdir(), "clade-secrets-"));
  writeFileSync(join(dir, "service.yaml"), yaml);
  return dir;
}

function makeService({ secrets = "secrets:\n  authSecret: TEST_SECRET\n" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "clade-secrets-svc-"));
  const serviceDir = join(root, "svc");
  mkdirSync(join(serviceDir, "src"), { recursive: true });
  writeFileSync(join(serviceDir, "service.yaml"), `type: plugin\n${secrets}`);
  writeFileSync(join(serviceDir, "config.schema.json"), JSON.stringify({ type: "object" }));
  writeFileSync(
    join(serviceDir, "openapi.yaml"),
    'openapi: 3.1.0\npaths:\n  /ping:\n    post:\n      operationId: ping\n      responses:\n        "200":\n          content:\n            application/json:\n              schema:\n                type: object\n                required: [secret]\n                properties:\n                  secret: { type: string }\n',
  );
  writeFileSync(
    join(serviceDir, "src", "handlers.js"),
    'export async function ping(ctx) { return { secret: ctx.secrets.authSecret }; }\n',
  );
  return { root };
}

test("loadManifest: secrets парсятся", () => {
  const dir = writeManifest("type: plugin\nsecrets:\n  authSecret: BETTER_AUTH_SECRET\n  googleClientSecret: GOOGLE_CLIENT_SECRET\n");
  assert.deepEqual(loadManifest(dir).secrets, {
    authSecret: "BETTER_AUTH_SECRET",
    googleClientSecret: "GOOGLE_CLIENT_SECRET",
  });
});

test("loadManifest: secrets отсутствуют — пустой объект", () => {
  const dir = writeManifest("type: plugin\n");
  assert.deepEqual(loadManifest(dir).secrets, {});
});

test("loadManifest: неверный ключ — ошибка", () => {
  const dir = writeManifest("type: plugin\nsecrets:\n  bad-key: BETTER_AUTH_SECRET\n");
  assert.throws(() => loadManifest(dir), /secrets key "bad-key" must match/);
});

test("loadManifest: значение не UPPER_SNAKE — ошибка", () => {
  const dir = writeManifest("type: plugin\nsecrets:\n  authSecret: lower_case\n");
  assert.throws(() => loadManifest(dir), /must name an environment variable in UPPER_SNAKE/);
});

test("secret доходит до хендлера", async () => {
  const { root } = makeService();
  const app = await serve({
    names: ["svc"],
    servicesDir: root,
    port: 0,
    host: "127.0.0.1",
    env: "test",
    processEnv: { TEST_SECRET: "s3cr3t-value" },
  });
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/svc/ping`, { method: "POST" });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { secret: "s3cr3t-value" });
  } finally {
    await app.close();
  }
});

test("отсутствие переменной — внятная ошибка на старте", async () => {
  const { root } = makeService();
  await assert.rejects(
    serve({ names: ["svc"], servicesDir: root, port: 0, host: "127.0.0.1", env: "test", processEnv: {} }),
    /secret "authSecret" needs environment variable TEST_SECRET/,
  );
});

test("значение секрета не попадает в логи", async () => {
  const { root } = makeService();
  const logs = [];
  const app = await serve({
    names: ["svc"],
    servicesDir: root,
    port: 0,
    host: "127.0.0.1",
    env: "test",
    processEnv: { TEST_SECRET: "s3cr3t-value" },
    logger: (level, msg) => logs.push(`${level} ${msg}`),
  });
  try {
    await fetch(`http://127.0.0.1:${app.address().port}/svc/ping`, { method: "POST" });
    assert.equal(
      logs.some((msg) => msg.includes("s3cr3t-value")),
      false,
      "secret value leaked into logs",
    );
  } finally {
    await app.close();
  }
});
