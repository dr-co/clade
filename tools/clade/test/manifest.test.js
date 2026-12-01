import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { loadManifest } from "../lib/manifest.js";
import { loadService } from "../lib/index.js";

function makeService(yaml, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "clade-svc-"));
  writeFileSync(join(dir, "service.yaml"), yaml);
  if (extra.configSchema !== undefined) {
    writeFileSync(join(dir, "config.schema.json"), extra.configSchema);
  }
  if (extra.openapi !== undefined) {
    writeFileSync(join(dir, "openapi.yaml"), extra.openapi);
  }
  if (extra.handlers !== undefined) {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "handlers.js"), extra.handlers);
  }
  return dir;
}

test("loadManifest читает валидный service.yaml", () => {
  const dir = makeService("type: plugin\ndepends: [a, b]\nsideservices: [c]\nconfig:\n  greetingPrefix: Привет\n");
  const m = loadManifest(dir);
  assert.equal(m.name, basename(dir));
  assert.equal(m.type, "plugin");
  assert.deepEqual(m.depends, ["a", "b"]);
  assert.deepEqual(m.sideservices, ["c"]);
  assert.deepEqual(m.config, { greetingPrefix: "Привет" });
});

test("type image — понятная ошибка «не поддерживается»", () => {
  const dir = makeService("type: image\n");
  assert.throws(() => loadManifest(dir), /not supported yet/);
});

test("type exec — понятная ошибка «не поддерживается»", () => {
  const dir = makeService("type: exec\n");
  assert.throws(() => loadManifest(dir), /not supported yet/);
});

test("неизвестный type — ошибка", () => {
  const dir = makeService("type: app\n");
  assert.throws(() => loadManifest(dir), /unknown type/);
});

test("depends не массив строк — ошибка", () => {
  const dir = makeService("type: plugin\ndepends: [1, 2]\n");
  assert.throws(() => loadManifest(dir), /depends.*array of strings/);
});

test("service.yaml отсутствует — ошибка", () => {
  const dir = mkdtempSync(join(tmpdir(), "clade-svc-"));
  assert.throws(() => loadManifest(dir), /missing service.yaml/);
});

test("невалидный config → падение с внятным сообщением", async () => {
  const dir = makeService(
    "type: plugin\nconfig:\n  greetingPrefix: 123\n",
    {
      configSchema: JSON.stringify({
        type: "object",
        additionalProperties: false,
        properties: { greetingPrefix: { type: "string" } },
      }),
      openapi: "openapi: 3.1.0\npaths: {}\n",
      handlers: "export {};\n",
    },
  );
  await assert.rejects(loadService(dir, basename(dir), dirname(dir)), /invalid config/);
});
