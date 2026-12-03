import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, buildGateway } from "clade-cli";

let app;
let baseUrl;

function makeGatewayService(root, auth) {
  mkdirSync(join(root, "gateway"), { recursive: true });
  writeFileSync(
    join(root, "gateway", "service.yaml"),
    `type: gateway\nconfig:\n  auth: ${JSON.stringify(auth ?? "")}\n`,
  );
  writeFileSync(join(root, "gateway", "config.schema.json"), JSON.stringify({ type: "object", properties: { auth: { type: "string" } } }));
}

function makeEchoService(root) {
  const dir = join(root, "echo");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "service.yaml"), "type: plugin\n");
  writeFileSync(join(dir, "config.schema.json"), JSON.stringify({ type: "object" }));
  writeFileSync(
    join(dir, "openapi.yaml"),
    `openapi: 3.1.0
paths:
  /ping:
    get:
      operationId: ping
      responses:
        "200":
          content:
            application/json:
              schema: { type: object }
  /echo:
    post:
      operationId: echo
      requestBody:
        required: true
        content:
          application/json:
            schema: { type: object }
      responses:
        "200":
          content:
            application/json:
              schema: { type: object }
`,
  );
  writeFileSync(
    join(dir, "src", "handlers.js"),
    `export async function ping() { return { ok: true }; }
export async function echo(ctx) { return { auth: ctx.headers.authorization ?? null, body: ctx.body }; }
`,
  );
}

function makeAuthGatewayService(root) {
  const dir = join(root, "gateway");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "service.yaml"), "type: gateway\n");
  writeFileSync(join(dir, "config.schema.json"), JSON.stringify({ type: "object" }));
  writeFileSync(
    join(dir, "src", "auth.js"),
    `export async function authenticate(ctx) {
  if (ctx.headers["x-reject"] === "1") {
    return { reject: { status: 403, code: "FORBIDDEN", message: "nope" } };
  }
  return {
    authorization: "Bearer hook-" + (ctx.headers["x-auth"] ?? "token"),
    cookies: ["prion_session=hooked; Path=/; HttpOnly"],
  };
}
`,
  );
}

before(async () => {
  const root = mkdtempSync(join(tmpdir(), "clade-gw-"));
  makeGatewayService(root, "our-token");
  makeEchoService(root);

  app = await serve({ names: ["gateway", "echo"], servicesDir: root, port: 0, host: "127.0.0.1", env: "test" });
  baseUrl = `http://127.0.0.1:${app.address().port}`;
});

after(async () => {
  if (app) await app.close();
});

test("gateway проксирует GET", async () => {
  const res = await fetch(`${baseUrl}/api/echo/ping`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true });
});

test("gateway проксирует POST и тело доходит", async () => {
  const res = await fetch(`${baseUrl}/api/echo/echo`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer client-token" },
    body: JSON.stringify({ n: 42 }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.body, { n: 42 });
  assert.equal(body.auth, "Bearer our-token", "Authorization должен быть перезаписан нашим токеном");
});

test("gateway: 404 на неизвестный сервис", async () => {
  const res = await fetch(`${baseUrl}/api/unknown/x`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error.code, "NOT_FOUND");
});

test("gateway: healthz и readyz свои", async () => {
  const h = await fetch(`${baseUrl}/healthz`);
  assert.equal(h.status, 200);
  assert.deepEqual(await h.json(), { status: "ok" });
  const r = await fetch(`${baseUrl}/readyz`);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { status: "ready" });
});

test("gateway: 502 при мёртвом upstream", async () => {
  const gw = buildGateway({ apiPrefix: "/api", targets: [{ name: "dead", port: 1 }] });
  await gw.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${gw.address().port}/api/dead/x`);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, "BAD_GATEWAY");
  } finally {
    await gw.close();
  }
});

test("gateway: хук authenticate — authorization уходит в upstream, cookies клиенту", async () => {
  const root = mkdtempSync(join(tmpdir(), "clade-gwauth-"));
  makeAuthGatewayService(root);
  makeEchoService(root);

  const a = await serve({ names: ["gateway", "echo"], servicesDir: root, port: 0, host: "127.0.0.1", env: "test" });
  try {
    const res = await fetch(`http://127.0.0.1:${a.address().port}/api/echo/echo`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-auth": "foo" },
      body: JSON.stringify({ n: 1 }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.auth, "Bearer hook-foo", "хук должен перезаписать Authorization");
    assert.ok(res.headers.getSetCookie().some((c) => c.startsWith("prion_session=hooked")));
  } finally {
    await a.close();
  }
});

test("gateway: хук reject — 403 и без проксирования", async () => {
  const root = mkdtempSync(join(tmpdir(), "clade-gwreject-"));
  makeAuthGatewayService(root);
  makeEchoService(root);

  const a = await serve({ names: ["gateway", "echo"], servicesDir: root, port: 0, host: "127.0.0.1", env: "test" });
  try {
    const res = await fetch(`http://127.0.0.1:${a.address().port}/api/echo/ping`, {
      headers: { "x-reject": "1" },
    });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.error.code, "FORBIDDEN");
  } finally {
    await a.close();
  }
});
