import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPolicy, serve } from "clade-cli";

function writePolicy(content) {
  const dir = mkdtempSync(join(tmpdir(), "clade-policy-"));
  const file = join(dir, "roles.yaml");
  if (content !== null) writeFileSync(file, content);
  return file;
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

test("loadPolicy: роли с true и числовым лимитом", () => {
  const file = writePolicy(
    "roles:\n  admin:\n    create_user: true\n    max_projects: 100\n  guest:\n    view_public: true\n",
  );
  const policy = loadPolicy(file);
  assert.deepEqual(policy.role("admin"), { create_user: true, max_projects: 100 });
  assert.equal(policy.role("missing"), undefined);
});

test("hasPermit/permitValue: true и лимит", () => {
  const file = writePolicy("roles:\n  member:\n    create_organization: true\n    max_projects: 3\n");
  const policy = loadPolicy(file);

  assert.equal(policy.hasPermit("member", "create_organization"), true);
  assert.equal(policy.permitValue("member", "create_organization"), true);

  assert.equal(policy.hasPermit("member", "max_projects"), true);
  assert.equal(policy.permitValue("member", "max_projects"), 3);

  assert.equal(policy.hasPermit("member", "nope"), false);
  assert.equal(policy.permitValue("member", "nope"), undefined);
  assert.equal(policy.hasPermit("ghost", "nope"), false);
});

test("version: хеш содержимого, меняется при изменении файла", () => {
  const file = writePolicy("roles:\n  admin:\n    create_user: true\n");
  const before = loadPolicy(file);
  assert.equal(before.version, sha256("roles:\n  admin:\n    create_user: true\n"));

  writeFileSync(file, "roles:\n  admin:\n    create_user: true\n    max_projects: 5\n");
  const after = loadPolicy(file);
  assert.notEqual(before.version, after.version);
});

test("отсутствие файла — пустая политика", () => {
  const policy = loadPolicy(writePolicy(null));
  assert.equal(policy.hasPermit("admin", "anything"), false);
  assert.equal(policy.permitValue("admin", "anything"), undefined);
  assert.equal(policy.role("admin"), undefined);
  assert.equal(policy.version, sha256(""));
});

test("валидация: кривое имя роли", () => {
  assert.throws(() => loadPolicy(writePolicy("roles:\n  BadRole:\n    x: true\n")), /role "BadRole"/);
  assert.throws(() => loadPolicy(writePolicy("roles:\n  '':\n    x: true\n")), /role ""/);
});

test("валидация: кривое имя пермита", () => {
  assert.throws(() => loadPolicy(writePolicy("roles:\n  admin:\n    BadPermit: true\n")), /permit "BadPermit"/);
});

test("точки в именах пермитов", () => {
  const policy = loadPolicy(
    writePolicy("roles:\n  admin:\n    test.apply: true\n    ticket.card.open: true\n"),
  );
  assert.equal(policy.hasPermit("admin", "test.apply"), true);
  assert.equal(policy.hasPermit("admin", "ticket.card.open"), true);

  for (const bad of ["test..apply", ".test", "test."]) {
    assert.throws(
      () => loadPolicy(writePolicy(`roles:\n  admin:\n    ${bad}: true\n`)),
      /permit/,
      `ожидали ошибку для имени ${bad}`,
    );
  }
});

test("роли с точками — ошибка (роли плоские)", () => {
  assert.throws(() => loadPolicy(writePolicy("roles:\n  a.b:\n    x: true\n")), /role "a.b"/);
});

test("валидация: значение false/null/строка/отрицательное/дробное — ошибка", () => {
  for (const bad of ["false", "null", '"x"', "-1", "1.5"]) {
    assert.throws(
      () => loadPolicy(writePolicy(`roles:\n  admin:\n    p: ${bad}\n`)),
      /must be true or a non-negative integer/,
      `ожидали ошибку для значения ${bad}`,
    );
  }
});

test("валидация: roles не mapping", () => {
  assert.throws(() => loadPolicy(writePolicy("roles: []\n")), /"roles" must be a mapping/);
  assert.throws(() => loadPolicy(writePolicy("roles:\n  admin: 1\n")), /must be a mapping of permits/);
});

test("ctx.policy доходит до хендлера", async () => {
  const root = mkdtempSync(join(tmpdir(), "clade-policy-svc-"));
  const svc = join(root, "svc");
  mkdirSync(join(svc, "src"), { recursive: true });
  writeFileSync(join(svc, "service.yaml"), "type: plugin\n");
  writeFileSync(join(svc, "config.schema.json"), JSON.stringify({ type: "object" }));
  writeFileSync(
    join(svc, "openapi.yaml"),
    'openapi: 3.1.0\npaths:\n  /check:\n    get:\n      operationId: check\n      responses:\n        "200":\n          content:\n            application/json:\n              schema: { type: object }\n',
  );
  writeFileSync(
    join(svc, "src", "handlers.js"),
    'export async function check(ctx) {\n  return {\n    has: ctx.policy.hasPermit("admin", "create_user"),\n    value: ctx.policy.permitValue("member", "max_projects"),\n    version: ctx.policy.version,\n  };\n}\n',
  );
  writeFileSync(join(root, "cluster.yaml"), "databases: {}\n");
  writeFileSync(join(root, "roles.yaml"), "roles:\n  admin:\n    create_user: true\n  member:\n    max_projects: 3\n");

  const app = await serve({ names: ["svc"], servicesDir: root, cluster: join(root, "cluster.yaml"), port: 0, host: "127.0.0.1", env: "test" });
  try {
    const res = await fetch(`http://127.0.0.1:${app.address().port}/api/svc/check`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.has, true);
    assert.equal(body.value, 3);
    assert.equal(typeof body.version, "string");
  } finally {
    await app.close();
  }
});
