import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "clade-cli";

const plugin = {
  name: "p",
  spec: {
    openapi: "3.1.0",
    paths: {
      "/users/me": {
        get: {
          operationId: "me",
          responses: { "200": { content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
      "/users/{id}": {
        get: {
          operationId: "user",
          parameters: [
            { name: "id", in: "path", required: true, schema: { type: "integer", minimum: 1 } },
          ],
          responses: { "200": { content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
      "/orgs/{a}/members/{b}": {
        get: {
          operationId: "members",
          parameters: [
            { name: "a", in: "path", required: true, schema: { type: "string" } },
            { name: "b", in: "path", required: true, schema: { type: "string" } },
          ],
          responses: { "200": { content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
      "/tags/{tag}": {
        get: {
          operationId: "tag",
          parameters: [
            { name: "tag", in: "path", required: true, schema: { type: "string", pattern: "^[a-z]+$" } },
          ],
          responses: { "200": { content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
      "/shared/{x}": {
        parameters: [{ name: "x", in: "path", required: true, schema: { type: "integer" } }],
        get: {
          operationId: "shared",
          responses: { "200": { content: { "application/json": { schema: { type: "object" } } } } },
        },
      },
    },
  },
  mount: "/p",
  configSchema: { type: "object" },
  needs: [],
  handlers: {
    me: () => ({ me: true }),
    user: (ctx) => ({ id: ctx.params.id }),
    members: (ctx) => ({ a: ctx.params.a, b: ctx.params.b }),
    tag: (ctx) => ({ tag: ctx.params.tag }),
    shared: (ctx) => ({ x: ctx.params.x }),
  },
};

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

test("один параметр доходит до хендлера и коэрсится в число", async () => {
  const res = await fetch(`${baseUrl}/p/users/42`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { id: 42 });
  assert.equal(typeof body.id, "number");
});

test("статический сегмент важнее параметра", async () => {
  const res = await fetch(`${baseUrl}/p/users/me`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { me: true });
});

test("два параметра", async () => {
  const res = await fetch(`${baseUrl}/p/orgs/acme/members/bob`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { a: "acme", b: "bob" });
});

test("невалидный параметр → 400", async () => {
  const res = await fetch(`${baseUrl}/p/users/abc`);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, "VALIDATION_ERROR");
});

test("параметр ниже минимума → 400", async () => {
  const res = await fetch(`${baseUrl}/p/users/0`);
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.error.code, "VALIDATION_ERROR");
});

test("pattern в параметре → 400 при несовпадении", async () => {
  const res = await fetch(`${baseUrl}/p/tags/ABC`);
  assert.equal(res.status, 400);
});

test("нет совпадения → 404", async () => {
  const res = await fetch(`${baseUrl}/p/unknown/extra/segments`);
  assert.equal(res.status, 404);
});

test("двойной слэш → 404", async () => {
  const res = await fetch(`${baseUrl}/p//users/me`);
  assert.equal(res.status, 404);
});

test("трейлинг слэш → 404", async () => {
  const res = await fetch(`${baseUrl}/p/users/me/`);
  assert.equal(res.status, 404);
});

test("pathItem.parameters применяются и коэрсятся", async () => {
  const res = await fetch(`${baseUrl}/p/shared/7`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body, { x: 7 });
  assert.equal(typeof body.x, "number");
});

test("дубль имени параметра в пути → падение на старте", () => {
  const dup = {
    name: "dup",
    spec: {
      openapi: "3.1.0",
      paths: { "/x/{y}/{y}": { get: { operationId: "x", responses: { "200": { description: "ok" } } } } },
    },
    mount: "/dup",
    configSchema: { type: "object" },
    needs: [],
    handlers: { x: () => ({}) },
  };
  assert.throws(() => buildApp({ plugins: [dup] }), /more than once/);
});
