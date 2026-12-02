import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "clade-cli";

const plugin = {
  name: "bin",
  spec: {
    openapi: "3.1.0",
    paths: {
      "/img": {
        get: {
          operationId: "img",
          responses: {
            "200": { content: { "image/jpeg": { schema: { type: "string", format: "binary" } } } },
          },
        },
      },
    },
  },
  mount: "/bin",
  configSchema: { type: "object" },
  needs: [],
  handlers: {
    img: () => ({
      status: 200,
      body: Buffer.from([0xff, 0xd8, 0xff, 0x00]),
      headers: { "content-type": "image/jpeg", "cache-control": "public, max-age=3600" },
    }),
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

test("Buffer body отправляется как сырые байты", async () => {
  const res = await fetch(`${baseUrl}/bin/img`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "image/jpeg");
  assert.equal(res.headers.get("cache-control"), "public, max-age=3600");
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([...bytes], [0xff, 0xd8, 0xff, 0x00]);
});
