import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "@prion/service-runtime";
import { plugin } from "../src/plugin.js";

let app;
let baseUrl;

before(async () => {
  app = buildApp({ plugins: [plugin], env: "test" });
  await app.listen(0, "127.0.0.1");
  baseUrl = `http://127.0.0.1:${app.address().port}`;
});

after(async () => {
  await app.close();
});

function post(target, path, body) {
  return fetch(`${target}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("200: имя подставляется из дефолта", async () => {
  const res = await post(baseUrl, "/tickets/echo", { count: 1 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { greeting: "Привет, мир!" });
});

test("200: имя из тела запроса", async () => {
  const res = await post(baseUrl, "/tickets/echo", { count: 2, name: "UNera" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { greeting: "Привет, UNera!" });
});

test("400: нет count", async () => {
  const res = await post(baseUrl, "/tickets/echo", {});
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.match(body.error.request_id, /^req-/);
  assert.ok(body.error.details.some((d) => d.keyword === "required"));
});

test("400: count меньше минимума", async () => {
  const res = await post(baseUrl, "/tickets/echo", { count: 0 });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.ok(body.error.details.some((d) => d.keyword === "minimum"));
});

test("404: неизвестный путь", async () => {
  const res = await post(baseUrl, "/nope", {});
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error.code, "NOT_FOUND");
});

test("healthz отвечает у хоста", async () => {
  const res = await fetch(`${baseUrl}/healthz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ok" });
});

test("500: ответ хендлера не соответствует спеке", async () => {
  const broken = {
    name: "broken",
    spec: {
      openapi: "3.1.0",
      paths: {
        "/bad": {
          get: {
            operationId: "bad",
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["ok"],
                      properties: { ok: { type: "boolean" } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    mount: "/broken",
    configSchema: { type: "object" },
    needs: [],
    handlers: { bad: () => ({ nope: true }) },
  };

  const a = buildApp({ plugins: [broken], env: "test" });
  await a.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${a.address().port}/broken/bad`);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, "RESPONSE_VALIDATION_ERROR");
  } finally {
    await a.close();
  }
});

test("production: ошибка без stack", async () => {
  const a = buildApp({ plugins: [plugin], env: "production" });
  await a.listen(0, "127.0.0.1");
  try {
    const target = `http://127.0.0.1:${a.address().port}`;
    const res = await post(target, "/tickets/echo", {});
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, "VALIDATION_ERROR");
    assert.equal("stack" in body.error, false);
  } finally {
    await a.close();
  }
});
