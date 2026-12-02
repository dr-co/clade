import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initCluster, createService } from "clade-cli";

const cli = fileURLToPath(new URL("../bin/cli.js", import.meta.url));

function tempDir() {
  return mkdtempSync(join(tmpdir(), "clade-scaffold-"));
}

test("initCluster создаёт скелет кластера", () => {
  const cwd = tempDir();
  const created = initCluster(cwd);

  assert.ok(existsSync(join(cwd, "cluster.yaml")));
  assert.ok(existsSync(join(cwd, "services")));
  assert.ok(existsSync(join(cwd, ".gitignore")));
  assert.ok(existsSync(join(cwd, "README.md")));

  assert.equal(readFileSync(join(cwd, ".gitignore"), "utf8"), "node_modules/\n.env\n*.log\ndist/\n");
  assert.match(readFileSync(join(cwd, "cluster.yaml"), "utf8"), /databases: \{\}/);
  assert.equal(created.length, 3);
});

test("initCluster не затирает существующий cluster.yaml", () => {
  const cwd = tempDir();
  writeFileSync(join(cwd, "cluster.yaml"), "databases: {}\n");

  assert.throws(() => initCluster(cwd), /already exists/);
  assert.equal(existsSync(join(cwd, ".gitignore")), false);
  assert.equal(existsSync(join(cwd, "README.md")), false);
  assert.equal(existsSync(join(cwd, "services")), false);
});

test("createService создаёт файлы сервиса", () => {
  const cwd = tempDir();
  const created = createService("tickets", { servicesDir: "services", cwd });

  const dir = join(cwd, "services", "tickets");
  assert.ok(existsSync(join(dir, "service.yaml")));
  assert.ok(existsSync(join(dir, "config.schema.json")));
  assert.ok(existsSync(join(dir, "openapi.yaml")));
  assert.ok(existsSync(join(dir, "src", "handlers.js")));
  assert.ok(existsSync(join(dir, "test", ".gitkeep")));

  assert.match(readFileSync(join(dir, "service.yaml"), "utf8"), /type: plugin/);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "config.schema.json"), "utf8")), {
    type: "object",
    additionalProperties: false,
    properties: {},
  });
  assert.match(readFileSync(join(dir, "openapi.yaml"), "utf8"), /title: tickets/);
  assert.match(readFileSync(join(dir, "src", "handlers.js"), "utf8"), /operationId/);
  assert.equal(created.length, 5);
});

test("createService: кривое имя — ошибка", () => {
  const cwd = tempDir();
  assert.throws(() => createService("Bad_Name", { servicesDir: "services", cwd }), /invalid service name/);
  assert.throws(() => createService("9bad", { servicesDir: "services", cwd }), /invalid service name/);
});

test("createService: существующий каталог — ошибка", () => {
  const cwd = tempDir();
  createService("alpha", { servicesDir: "services", cwd });
  assert.throws(() => createService("alpha", { servicesDir: "services", cwd }), /already exists/);
});

test("smoke: clade init → clade serve говорит no service specified", () => {
  const cwd = tempDir();
  const init = spawnSync(process.execPath, [cli, "init"], { cwd, encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);

  const serve = spawnSync(process.execPath, [cli, "serve"], { cwd, encoding: "utf8" });
  assert.notEqual(serve.status, 0);
  assert.match(serve.stderr, /no service specified/);
});
