import { test } from "node:test";
import assert from "node:assert/strict";
import { HttpError, errorBody } from "clade-cli";
import { HttpError as HttpErrorFromSubpath, errorBody as errorBodyFromSubpath } from "clade-cli/errors";

test("HttpError и errorBody доступны из публичного API", () => {
  assert.equal(typeof HttpError, "function");
  assert.equal(typeof errorBody, "function");
  assert.equal(HttpError, HttpErrorFromSubpath);
  assert.equal(errorBody, errorBodyFromSubpath);
});

test("HttpError несёт статус, код и details", () => {
  const err = new HttpError(401, "UNAUTHORIZED", "no session", [{ keyword: "required" }]);
  assert.equal(err.status, 401);
  assert.equal(err.code, "UNAUTHORIZED");
  assert.equal(err.message, "no session");
  assert.equal(err.details.length, 1);
});

test("errorBody формирует единый формат и гейтит details/stack", () => {
  const err = new HttpError(400, "VALIDATION_ERROR", "bad", [{ keyword: "required" }]);

  const dev = errorBody(err, "req-1", "test");
  assert.equal(dev.error.code, "VALIDATION_ERROR");
  assert.equal(dev.error.request_id, "req-1");
  assert.ok(Array.isArray(dev.error.details));
  assert.ok(dev.error.stack);

  const prod = errorBody(err, "req-1", "production");
  assert.equal("stack" in prod.error, false);
  assert.equal("details" in prod.error, false);
});
