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

test("один параметр доходит до хендлера", async () => {
  const res = await fetch(`${baseUrl}/p/users/42`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: "42" });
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
