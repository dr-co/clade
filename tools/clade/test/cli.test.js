import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/cli.js", import.meta.url));
const servicesDir = fileURLToPath(new URL("../../../services", import.meta.url));

function run(args) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

test("clade --help печатает usage и выходит 0", () => {
  const r = run(["--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: clade/);
});

test("clade serve --help печатает usage и выходит 0", () => {
  const r = run(["serve", "--help"]);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /Usage: clade serve/);
});

test("без аргументов — usage и ненулевой код", () => {
  const r = run([]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Usage: clade/);
});

test("clade serve без -n — ошибка с подсказкой", () => {
  const r = run(["serve"]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no service specified/);
  assert.match(r.stderr, /-n/);
});

test("неизвестное имя сервиса — ошибка со списком найденных", () => {
  const r = run(["serve", "-n", "unknown", "--services-dir", servicesDir]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unknown service "unknown"/);
  assert.match(r.stderr, /tickets/);
});
