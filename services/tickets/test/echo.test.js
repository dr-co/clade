import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { buildApp, serve } from "clade-cli";

const servicesDir = fileURLToPath(new URL("../..", import.meta.url));

const emptyPlugin = {
  name: "empty",
  spec: { openapi: "3.1.0", paths: {} },
  mount: "/empty",
  configSchema: { type: "object" },
  needs: [],
  handlers: {},
};

let app;
let baseUrl;

before(async () => {
  app = await serve({ names: ["tickets"], servicesDir, port: 0, host: "127.0.0.1", env: "test" });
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

function rawRequest({ port, path, method = "POST", headers = {}, chunks = [] }) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path, method, headers },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
      },
    );
    req.on("error", (e) => resolve({ error: e.message }));
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

test("200: имя подставляется из дефолта", async () => {
  const res = await post(baseUrl, "/api/tickets/echo", { count: 1 });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { greeting: "Привет, мир!" });
});

test("200: имя из тела запроса", async () => {
  const res = await post(baseUrl, "/api/tickets/echo", { count: 2, name: "UNera" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { greeting: "Привет, UNera!" });
});

test("400: нет count", async () => {
  const res = await post(baseUrl, "/api/tickets/echo", {});
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, "VALIDATION_ERROR");
  assert.match(body.error.request_id, /^req-/);
  assert.ok(body.error.details.some((d) => d.keyword === "required"));
});

test("400: count меньше минимума", async () => {
  const res = await post(baseUrl, "/api/tickets/echo", { count: 0 });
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

test("readyz отвечает у хоста", async () => {
  const res = await fetch(`${baseUrl}/readyz`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: "ready" });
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

test("production: ошибка без stack и details", async () => {
  const a = await serve({ names: ["tickets"], servicesDir, port: 0, host: "127.0.0.1", env: "production" });
  try {
    const res = await post(`http://127.0.0.1:${a.address().port}`, "/api/tickets/echo", {});
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error.code, "VALIDATION_ERROR");
    assert.equal("stack" in body.error, false);
    assert.equal("details" in body.error, false);
  } finally {
    await a.close();
  }
});

test("env по умолчанию production (без stack/details)", async () => {
  const a = await serve({ names: ["tickets"], servicesDir, port: 0, host: "127.0.0.1" });
  try {
    const res = await post(`http://127.0.0.1:${a.address().port}`, "/api/tickets/echo", {});
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal("stack" in body.error, false);
    assert.equal("details" in body.error, false);
  } finally {
    await a.close();
  }
});

test("413: Content-Length больше лимита", async () => {
  const a = await serve({ names: ["tickets"], servicesDir, port: 0, host: "127.0.0.1", env: "test", maxBodySize: 1024 });
  try {
    const res = await post(`http://127.0.0.1:${a.address().port}`, "/api/tickets/echo", {
      count: 1,
      padding: "x".repeat(2048),
    });
    assert.equal(res.status, 413);
    const body = await res.json();
    assert.equal(body.error.code, "PAYLOAD_TOO_LARGE");
  } finally {
    await a.close();
  }
});

test("413: фактический размер больше лимита (chunked)", async () => {
  const a = await serve({ names: ["tickets"], servicesDir, port: 0, host: "127.0.0.1", env: "test", maxBodySize: 32 });
  try {
    const result = await rawRequest({
      port: a.address().port,
      path: "/api/tickets/echo",
      headers: { "content-type": "application/json" },
      chunks: ["x".repeat(16), "x".repeat(16), "x".repeat(16)],
    });
    assert.equal(result.status, 413);
    assert.equal(JSON.parse(result.body).error.code, "PAYLOAD_TOO_LARGE");
  } finally {
    await a.close();
  }
});

test("415: неверный Content-Type", async () => {
  const res = await fetch(`${baseUrl}/api/tickets/echo`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: JSON.stringify({ count: 1 }),
  });
  assert.equal(res.status, 415);
  const body = await res.json();
  assert.equal(body.error.code, "UNSUPPORTED_MEDIA_TYPE");
});

test("415: нет Content-Type", async () => {
  const result = await rawRequest({
    port: app.address().port,
    path: "/api/tickets/echo",
    chunks: [JSON.stringify({ count: 1 })],
  });
  assert.equal(result.status, 415);
  assert.equal(JSON.parse(result.body).error.code, "UNSUPPORTED_MEDIA_TYPE");
});

test("buildApp падает при коллизии маршрутов", () => {
  const make = (name) => ({
    name,
    spec: {
      openapi: "3.1.0",
      paths: { "/x": { post: { operationId: "x", responses: {} } } },
    },
    mount: "/dup",
    configSchema: { type: "object" },
    needs: [],
    handlers: { x: () => ({}) },
  });
  assert.throws(() => buildApp({ plugins: [make("a"), make("b")] }), /route collision/);
});

test("configSchema: кастомный конфиг доходит до хендлера", async () => {
  const p = {
    name: "cfg",
    spec: {
      openapi: "3.1.0",
      paths: {
        "/x": {
          post: {
            operationId: "x",
            requestBody: { content: { "application/json": { schema: { type: "object", properties: {} } } } },
            responses: {
              "200": {
                content: { "application/json": { schema: { type: "object", required: ["g"], properties: { g: { type: "string" } } } } },
              },
            },
          },
        },
      },
    },
    mount: "/cfg",
    configSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        greetingPrefix: { type: "string", default: "Привет" },
        punctuation: { type: "string", default: "!" },
      },
    },
    config: { greetingPrefix: "Hi", punctuation: "?" },
    needs: [],
    handlers: { x: (ctx) => ({ g: `${ctx.config.greetingPrefix}${ctx.config.punctuation}` }) },
  };

  const a = buildApp({ plugins: [p], env: "test" });
  await a.listen(0, "127.0.0.1");
  try {
    const res = await post(`http://127.0.0.1:${a.address().port}`, "/cfg/x", {});
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { g: "Hi?" });
  } finally {
    await a.close();
  }
});

test("configSchema: невалидный конфиг → buildApp падает", () => {
  const bad = {
    name: "cfg",
    spec: { openapi: "3.1.0", paths: {} },
    mount: "/cfg",
    configSchema: { type: "object", additionalProperties: false, properties: { greetingPrefix: { type: "string" } } },
    config: { greetingPrefix: 123 },
    needs: [],
    handlers: {},
  };
  assert.throws(() => buildApp({ plugins: [bad] }), /config for plugin "cfg" is invalid/);
});

test("error-ответ валидируется против объявленной схемы ($ref)", async () => {
  const logs = [];
  const badErr = {
    name: "baderr",
    spec: {
      openapi: "3.1.0",
      paths: {
        "/x": {
          post: {
            operationId: "x",
            requestBody: {
              required: true,
              content: {
                "application/json": {
                  schema: { type: "object", required: ["a"], properties: { a: { type: "integer" } } },
                },
              },
            },
            responses: {
              "200": {
                content: { "application/json": { schema: { type: "object", properties: { ok: { type: "boolean" } } } } },
              },
              "400": {
                content: { "application/json": { schema: { $ref: "#/components/schemas/Impossible" } } },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Impossible: { type: "object", required: ["not_produced"], properties: { not_produced: { type: "string" } } },
        },
      },
    },
    mount: "/baderr",
    configSchema: { type: "object" },
    needs: [],
    handlers: { x: () => ({ ok: true }) },
  };

  const a = buildApp({ plugins: [badErr], env: "test", logger: (level, msg) => logs.push([level, msg]) });
  await a.listen(0, "127.0.0.1");
  try {
    const res = await post(`http://127.0.0.1:${a.address().port}`, "/baderr/x", {});
    assert.equal(res.status, 400);
    assert.ok(
      logs.some(([level, msg]) => level === "error" && msg.includes("does not match spec")),
      "ожидали, что 400-ответ будет реально провалидирован против объявленной схемы",
    );
  } finally {
    await a.close();
  }
});

test("201: код ответа из спеки", async () => {
  const codes = makeCodesPlugin();
  const a = buildApp({ plugins: [codes], env: "test" });
  await a.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${a.address().port}/codes/created`, { method: "POST" });
    assert.equal(res.status, 201);
    assert.deepEqual(await res.json(), { id: 7 });
  } finally {
    await a.close();
  }
});

test("204: ответ без тела и без content-length", async () => {
  const codes = makeCodesPlugin();
  const a = buildApp({ plugins: [codes], env: "test" });
  await a.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${a.address().port}/codes/empty`, { method: "POST" });
    assert.equal(res.status, 204);
    assert.equal(await res.text(), "");

    const raw = await rawRequest({ port: a.address().port, path: "/codes/empty" });
    assert.equal(raw.status, 204);
    assert.equal(raw.headers["content-length"], undefined);
    assert.equal(raw.headers["content-type"], undefined);
  } finally {
    await a.close();
  }
});

test("500: хендлер вернул код, которого нет в спеке", async () => {
  const codes = makeCodesPlugin();
  const a = buildApp({ plugins: [codes], env: "test" });
  await a.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${a.address().port}/codes/badstatus`, { method: "POST" });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, "RESPONSE_VALIDATION_ERROR");
  } finally {
    await a.close();
  }
});

test("таймауты сервера берутся из конфига", () => {
  const a = buildApp({ plugins: [emptyPlugin], requestTimeout: 120_000, headersTimeout: 30_000, keepAliveTimeout: 1_000 });
  assert.equal(a.server.requestTimeout, 120_000);
  assert.equal(a.server.headersTimeout, 30_000);
  assert.equal(a.server.keepAliveTimeout, 1_000);

  const b = buildApp({ plugins: [emptyPlugin] });
  assert.equal(b.server.requestTimeout, 300_000);
  assert.equal(b.server.headersTimeout, 60_000);
  assert.equal(b.server.keepAliveTimeout, 5_000);
});

test("graceful shutdown: close останавливает сервер", async () => {
  const a = buildApp({ plugins: [emptyPlugin], env: "test" });
  await a.listen(0, "127.0.0.1");
  const url = `http://127.0.0.1:${a.address().port}`;
  assert.equal((await fetch(`${url}/healthz`)).status, 200);
  await a.close();
  assert.equal(a.address(), null);
  await assert.rejects(fetch(`${url}/healthz`));
});

test("graceful shutdown: закрывает idle keep-alive соединение", async () => {
  const a = buildApp({ plugins: [emptyPlugin], env: "test" });
  await a.listen(0, "127.0.0.1");
  const { port } = a.address();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

  await new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: "/healthz", agent }, (res) => {
        res.resume();
        res.on("end", resolve);
      })
      .on("error", reject);
  });

  await a.close({ timeout: 1_000 });
  assert.equal(a.address(), null);
  agent.destroy();
});

test("idleTimeout: молчащий сокет уничтожается", async () => {
  const a = buildApp({ plugins: [emptyPlugin], env: "test", idleTimeout: 150 });
  await a.listen(0, "127.0.0.1");
  try {
    const { port } = a.address();
    const closed = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 1500);
      const sock = net.connect(port, "127.0.0.1");
      const done = (value) => {
        clearTimeout(timer);
        resolve(value);
      };
      sock.on("connect", () => {});
      sock.on("close", () => done(true));
      sock.on("error", () => done(true));
    });
    assert.equal(closed, true, "молчащий сокет должен быть уничтожен по idleTimeout");
  } finally {
    await a.close();
  }
});

test("413: соединение закрывается, не остаётся полуоткрытым", async () => {
  const a = await serve({ names: ["tickets"], servicesDir, port: 0, host: "127.0.0.1", env: "test", maxBodySize: 16 });
  try {
    const { port } = a.address();
    const result = await new Promise((resolve) => {
      const sock = net.connect(port, "127.0.0.1");
      let buf = "";
      const timer = setTimeout(() => resolve({ closed: false, buf }), 1500);
      const done = (closed) => {
        clearTimeout(timer);
        resolve({ closed, buf });
      };
      sock.on("connect", () => {
        sock.write(
          "POST /api/tickets/echo HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n" +
            "y".repeat(100),
        );
      });
      sock.on("data", (d) => (buf += d.toString()));
      sock.on("close", () => done(true));
      sock.on("error", () => done(true));
    });
    assert.ok(result.buf.includes("413"), "ожидали ответ 413");
    assert.equal(result.closed, true, "сокет должен закрыться после 413");
  } finally {
    await a.close();
  }
});

test("headersTimeout клампится к requestTimeout с предупреждением", () => {
  const logs = [];
  const a = buildApp({
    plugins: [emptyPlugin],
    logger: (level, msg) => logs.push([level, msg]),
    requestTimeout: 10_000,
    headersTimeout: 30_000,
  });
  assert.equal(a.server.headersTimeout, 10_000);
  assert.ok(logs.some(([level]) => level === "warn"));
});

test("500: 204 с телом → BODY_NOT_ALLOWED", async () => {
  const p = {
    name: "body204",
    spec: {
      openapi: "3.1.0",
      paths: { "/x": { post: { operationId: "x", responses: { "204": { description: "no content" } } } } },
    },
    mount: "/body204",
    configSchema: { type: "object" },
    needs: [],
    handlers: { x: () => ({ status: 204, body: { x: 1 } }) },
  };
  const a = buildApp({ plugins: [p], env: "test" });
  await a.listen(0, "127.0.0.1");
  try {
    const res = await fetch(`http://127.0.0.1:${a.address().port}/body204/x`, { method: "POST" });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.equal(body.error.code, "BODY_NOT_ALLOWED");
  } finally {
    await a.close();
  }
});

test("validatePluginConfig не мутирует plugin.config", () => {
  const p = {
    name: "cfg",
    spec: { openapi: "3.1.0", paths: {} },
    mount: "/cfg",
    configSchema: { type: "object", properties: { a: { type: "string", default: "x" } } },
    config: {},
    needs: [],
    handlers: {},
  };
  buildApp({ plugins: [p] });
  assert.deepEqual(p.config, {});
});

test("Content-Type: application/json-patch+json принимается", async () => {
  const res = await fetch(`${baseUrl}/api/tickets/echo`, {
    method: "POST",
    headers: { "content-type": "application/json-patch+json" },
    body: JSON.stringify({ count: 1 }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { greeting: "Привет, мир!" });
});

function makeCodesPlugin() {
  return {
    name: "codes",
    spec: {
      openapi: "3.1.0",
      paths: {
        "/created": {
          post: {
            operationId: "created",
            responses: {
              "201": {
                content: {
                  "application/json": {
                    schema: { type: "object", required: ["id"], properties: { id: { type: "integer" } } },
                  },
                },
              },
            },
          },
        },
        "/empty": {
          post: {
            operationId: "empty",
            responses: { "204": { description: "no content" } },
          },
        },
        "/badstatus": {
          post: {
            operationId: "badstatus",
            responses: {
              "200": { content: { "application/json": { schema: { type: "object" } } } },
            },
          },
        },
      },
    },
    mount: "/codes",
    configSchema: { type: "object" },
    needs: [],
    handlers: {
      created: () => ({ status: 201, body: { id: 7 } }),
      empty: () => ({ status: 204, body: undefined }),
      badstatus: () => ({ status: 999, body: {} }),
    },
  };
}
