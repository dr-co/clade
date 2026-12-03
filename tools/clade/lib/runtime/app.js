import http from "node:http";
import { randomUUID } from "node:crypto";
import Ajv from "ajv";
import { HttpError, errorBody } from "./errors.js";
import { loadPolicy } from "../policy.js";

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "options", "head", "trace"];

const defaultLogger = (level, message) => {
  const line = `[${level}] ${message}`;
  (level === "error" ? console.error : console.log)(line);
};

export function buildApp(config) {
  const env = config.env ?? "production";
  const logger = config.logger ?? defaultLogger;
  const plugins = config.plugins ?? [];
  const exposeErrors = config.exposeErrors === true;
  const databases = config.databases;
  const policy = config.policy ?? loadPolicy(null);
  const maxBodySize = config.maxBodySize ?? 1024 * 1024;
  const requestTimeout = config.requestTimeout ?? 300_000;
  const keepAliveTimeout = config.keepAliveTimeout ?? 5_000;
  const gracefulShutdownTimeout = config.gracefulShutdownTimeout ?? 10_000;
  const idleTimeout = config.idleTimeout ?? 30_000;

  // Node throws ERR_OUT_OF_RANGE if headersTimeout > requestTimeout; clamp with a
  // readable message instead of leaking the internals to the operator.
  let headersTimeout = config.headersTimeout ?? 60_000;
  if (headersTimeout > requestTimeout) {
    logger(
      "warn",
      `headersTimeout (${headersTimeout}) exceeds requestTimeout (${requestTimeout}); clamping headersTimeout to requestTimeout`,
    );
    headersTimeout = requestTimeout;
  }

  assertNeedsSatisfied(plugins);

  const pluginConfigs = new Map();
  for (const plugin of plugins) pluginConfigs.set(plugin, validatePluginConfig(plugin));

  const routes = buildRoutes(plugins);
  for (const route of routes) route.config = pluginConfigs.get(route.plugin);
  assertNoRouteCollisions(routes);
  const validators = buildValidators(routes);

  const ctx = { env, logger, routes, validators, maxBodySize, databases, policy };

  const server = http.createServer(
    { requestTimeout, headersTimeout, keepAliveTimeout },
    (req, res) => handleRequest(req, res, ctx),
  );

  // headersTimeout does not cover a connection that sends nothing at all, so an
  // explicit inactivity timeout on the socket is required against slowloris.
  if (idleTimeout > 0) {
    server.on("connection", (socket) => socket.setTimeout(idleTimeout, () => socket.destroy()));
  }

  return {
    server,
    address: () => server.address(),
    listen: (port = 0, host = "127.0.0.1") =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve(server);
        });
      }),
    close: (opts = {}) => {
      const timeout = opts.timeout ?? gracefulShutdownTimeout;
      return new Promise((resolve) => {
        const timer = setTimeout(() => server.closeAllConnections(), timeout);
        timer.unref();
        server.close(async () => {
          clearTimeout(timer);
          if (databases) await databases.close();
          resolve();
        });
        server.closeIdleConnections();
      });
    },
  };
}

function buildRoutes(plugins) {
  const routes = [];
  for (const plugin of plugins) {
    const mount = normalizeMount(plugin.mount ?? `/${plugin.name}`);
    const mountSegments = mount === "/" ? [] : parsePath(mount);
    for (const [specPath, pathItem] of Object.entries(plugin.spec?.paths ?? {})) {
      const specSegments = parsePath(specPath);
      assertNoDuplicateParams(specPath, specSegments);
      for (const method of HTTP_METHODS) {
        const operation = pathItem?.[method];
        if (operation?.operationId) {
          const fullSegments = [...mountSegments, ...specSegments];
          routes.push({
            method: method.toUpperCase(),
            specPath,
            path: `/${specPath.replace(/^\/+/, "")}`,
            operation,
            operationId: operation.operationId,
            plugin,
            mount,
            fullSegments,
            staticCount: fullSegments.filter((segment) => segment.type === "literal").length,
            pathParams: collectPathParams(specPath, method, pathItem, operation),
          });
        }
      }
    }
  }
  // Static segments win over parameters: /users/me must not fall through to
  // /users/{id}. Sorting by the number of literal segments gives that priority.
  routes.sort((a, b) => b.staticCount - a.staticCount);
  return routes;
}

function assertNoDuplicateParams(specPath, segments) {
  const seen = new Set();
  for (const segment of segments) {
    if (segment.type === "param") {
      if (seen.has(segment.name)) {
        throw new Error(`path "${specPath}" declares the parameter "{${segment.name}}" more than once`);
      }
      seen.add(segment.name);
    }
  }
}

function collectPathParams(specPath, method, pathItem, operation) {
  const byName = new Map();
  const add = (params, basePointer) => {
    for (const [index, param] of Object.entries(params ?? [])) {
      if (param?.in === "path" && param?.name) {
        byName.set(param.name, `${basePointer}/parameters/${index}/schema`);
      }
    }
  };
  // Operation-level parameters override pathItem-level ones.
  add(pathItem?.parameters, `/paths/${esc(specPath)}`);
  add(operation?.parameters, `/paths/${esc(specPath)}/${method}`);
  return [...byName].map(([name, pointer]) => ({ name, pointer }));
}

function parsePath(path) {
  return path
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      const param = /^\{([^}]+)\}$/.exec(segment);
      if (param) return { type: "param", name: param[1] };
      return { type: "literal", value: segment };
    });
}

function matchRoute(routes, method, pathname) {
  const raw = pathname.split("/");
  // Drop the empty segment produced by the leading slash, but keep any other
  // empty segment: a double slash or a trailing slash is a malformed path and
  // must 404, not collapse into a neighbouring route.
  const segments = raw[0] === "" ? raw.slice(1) : raw;
  if (segments.some((segment) => segment === "")) return null;

  for (const route of routes) {
    if (route.method !== method || route.fullSegments.length !== segments.length) continue;

    const params = {};
    let matched = true;
    for (let i = 0; i < segments.length; i += 1) {
      const pattern = route.fullSegments[i];
      const value = segments[i];
      if (pattern.type === "literal") {
        if (pattern.value !== value) {
          matched = false;
          break;
        }
      } else {
        try {
          params[pattern.name] = decodeURIComponent(value);
        } catch {
          matched = false;
          break;
        }
      }
    }

    if (matched) return { route, params };
  }
  return null;
}

function normalizeMount(mount) {
  const trimmed = mount.replace(/^\/+|\/+$/g, "");
  return trimmed === "" ? "/" : `/${trimmed}`;
}

function routePath(route) {
  const mount = route.mount === "/" ? "" : route.mount;
  return `${mount}${route.path}`;
}

function routeKey(route) {
  return `${route.method} ${routePath(route)}`;
}

function assertNoRouteCollisions(routes) {
  const seen = new Set();
  for (const route of routes) {
    const key = routeKey(route);
    if (seen.has(key)) {
      throw new Error(`route collision: ${key}`);
    }
    seen.add(key);
  }
}

const esc = (part) => String(part).replace(/~/g, "~0").replace(/\//g, "~1");

function requestPointer(route) {
  return `/paths/${esc(route.specPath)}/${route.method.toLowerCase()}/requestBody/content/application~1json/schema`;
}

function responsePointer(route, statusCode) {
  return `/paths/${esc(route.specPath)}/${route.method.toLowerCase()}/responses/${esc(statusCode)}/content/application~1json/schema`;
}

function buildValidators(routes) {
  // strict:false — the OpenAPI 3.1 Schema Object may carry annotation keywords
  // (example, discriminator, xml) that are not JSON Schema 2020-12 assertions;
  // ajv would otherwise flag them as unknown keywords.
  //
  // Each plugin's whole spec is registered once, and every request/response schema
  // is compiled through a $ref into it, so $ref: "#/components/schemas/..." resolves
  // against that plugin's own spec document.
  const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false });
  // Path parameters arrive as URL segments (strings); coerce so that a path
  // param declared as integer is accepted and validated, not rejected as a type
  // mismatch against a string.
  const paramAjv = new Ajv({ allErrors: true, coerceTypes: true, strict: false });

  const specIds = new Map();
  let nextId = 0;
  for (const route of routes) {
    if (!specIds.has(route.plugin)) {
      specIds.set(route.plugin, `spec-${nextId++}`);
      ajv.addSchema(route.plugin.spec, specIds.get(route.plugin));
      paramAjv.addSchema(route.plugin.spec, specIds.get(route.plugin));
    }
  }

  const validators = new Map();
  for (const route of routes) {
    const specId = specIds.get(route.plugin);
    const entry = { request: null, responses: new Map(), params: [] };

    if (route.operation.requestBody?.content?.["application/json"]?.schema) {
      entry.request = ajv.compile({ $ref: `${specId}#${requestPointer(route)}` });
      entry.requireBody = route.operation.requestBody?.required === true;
    }

    for (const [statusCode, response] of Object.entries(route.operation.responses ?? {})) {
      if (response?.content?.["application/json"]?.schema) {
        entry.responses.set(statusCode, ajv.compile({ $ref: `${specId}#${responsePointer(route, statusCode)}` }));
      }
    }

    for (const param of route.pathParams ?? []) {
      // Wrap the raw value in an object so ajv's coerceTypes writes the coerced
      // value back (primitives are passed by value and would not be updated).
      entry.params.push({
        name: param.name,
        validate: paramAjv.compile({
          type: "object",
          required: ["value"],
          properties: { value: { $ref: `${specId}#${param.pointer}` } },
        }),
      });
    }

    validators.set(routeKey(route), entry);
  }

  return validators;
}

const configAjv = new Ajv({ allErrors: true, useDefaults: true, strict: false });

function validatePluginConfig(plugin) {
  if (plugin.configSchema === undefined) return undefined;
  const config = plugin.config === undefined ? {} : structuredClone(plugin.config);
  const validate = configAjv.compile(plugin.configSchema);
  if (!validate(config)) {
    throw new Error(
      `config for plugin "${plugin.name}" is invalid: ${configAjv.errorsText(validate.errors)}`,
    );
  }
  return config;
}

function assertNeedsSatisfied(plugins) {
  const names = new Set(plugins.map((plugin) => plugin.name));
  for (const plugin of plugins) {
    for (const need of plugin.needs ?? []) {
      if (!names.has(need)) {
        throw new Error(`plugin "${plugin.name}" needs "${need}", but it is not registered`);
      }
    }
  }
}

async function handleRequest(req, res, ctx) {
  const { env, exposeErrors, logger, routes, validators, maxBodySize, databases, policy } = ctx;
  const requestId = `req-${randomUUID()}`;
  let route = null;
  let bodyConsumed = false;

  try {
    const method = req.method;
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;

    logger("info", `${method} ${pathname} request_id=${requestId}`);

    if (method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (method === "GET" && pathname === "/readyz") {
      sendJson(res, 200, { status: "ready" });
      return;
    }

    const matched = matchRoute(routes, method, pathname);
    if (!matched) {
      throw new HttpError(404, "NOT_FOUND", `No route for ${method} ${pathname}`);
    }
    route = matched.route;
    const params = matched.params;

    const validator = validators.get(routeKey(route));

    for (const param of validator?.params ?? []) {
      const box = { value: params[param.name] };
      if (!param.validate(box)) {
        throw new HttpError(
          400,
          "VALIDATION_ERROR",
          `Path parameter "${param.name}" is invalid`,
          ajvDetails(param.validate.errors),
        );
      }
      params[param.name] = box.value;
    }

    assertContentType(req, route);
    const body = await readBody(req, route, maxBodySize);
    bodyConsumed = true;

    if (validator?.request && !validator.request(body)) {
      throw new HttpError(
        400,
        "VALIDATION_ERROR",
        "Request validation failed",
        ajvDetails(validator.request.errors),
      );
    }

    const handler = route.plugin.handlers?.[route.operationId];
    if (typeof handler !== "function") {
      throw new HttpError(500, "NO_HANDLER", `No handler registered for operationId "${route.operationId}"`);
    }

    const result = await handler({
      requestId,
      body,
      params,
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
      config: route.config,
      db: databases ? (name) => databases.db(route.plugin.name, name) : undefined,
      secrets: route.plugin.secrets ?? {},
      policy,
    });

    const { status, body: resultBody, headers: resultHeaders } = normalizeResult(result);

    if ((status === 204 || status === 205) && resultBody !== undefined && resultBody !== null) {
      throw new HttpError(500, "BODY_NOT_ALLOWED", `${status} response must not have a body`);
    }

    const declaredStatuses = Object.keys(route.operation.responses ?? {});
    if (!declaredStatuses.includes(String(status))) {
      throw new HttpError(
        500,
        "RESPONSE_VALIDATION_ERROR",
        `Handler returned status ${status}, which is not declared in the spec`,
      );
    }

    const responseValidator = validator?.responses.get(String(status));
    const isBinary = resultBody instanceof Uint8Array;
    if (responseValidator && !isBinary && !responseValidator(resultBody)) {
      throw new HttpError(
        500,
        "RESPONSE_VALIDATION_ERROR",
        "Handler returned a response that does not match the spec",
        ajvDetails(responseValidator.errors),
      );
    }

    if (status === 204 || status === 205) sendEmpty(res, status);
    else if (isBinary) sendBinary(res, status, resultBody, resultHeaders);
    else sendJson(res, status, resultBody, resultHeaders);
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500;
    if (status >= 500) {
      const where = `${req.method} ${req.url} request_id=${requestId}`;
      logger("error", `${where} failed: ${err?.stack ?? err}`);
    }
    respondWithError(res, err, {
      env,
      exposeErrors,
      logger,
      requestId,
      validator: route ? validators.get(routeKey(route)) : null,
      closeConnection: !bodyConsumed,
    });
  }
}

function isJsonContentType(value) {
  const mime = (value ?? "").split(";")[0].trim().toLowerCase();
  return mime === "application/json" || mime.endsWith("+json");
}

function assertContentType(req, route) {
  const content = route.operation.requestBody?.content;
  if (!content) return;
  if (content["application/json"] && !isJsonContentType(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json or a +json media type");
  }
}

async function readBody(req, route, maxBodySize) {
  if (!route.operation.requestBody) return undefined;

  const contentLength = Number.parseInt(req.headers["content-length"] ?? "", 10);
  if (Number.isFinite(contentLength) && contentLength > maxBodySize) {
    throw new HttpError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBodySize} bytes`);
  }

  const raw = await collectBody(req, maxBodySize);

  if (route.operation.requestBody?.required && raw.trim() === "") {
    throw new HttpError(400, "VALIDATION_ERROR", "Request body is required");
  }
  if (raw.trim() === "") return undefined;

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Request body is not valid JSON");
  }
  return parsed;
}

function collectBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let exceeded = false;

    req.on("data", (chunk) => {
      if (exceeded) return;
      size += chunk.length;
      if (size > maxBytes) {
        exceeded = true;
        reject(new HttpError(413, "PAYLOAD_TOO_LARGE", `Request body exceeds ${maxBytes} bytes`));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!exceeded) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

function normalizeResult(result) {
  if (
    result &&
    typeof result === "object" &&
    typeof result.status === "number" &&
    Object.hasOwn(result, "body")
  ) {
    return { status: result.status, body: result.body, headers: result.headers };
  }
  return { status: 200, body: result, headers: undefined };
}

function ajvDetails(errors) {
  return (errors ?? []).map((err) => ({
    path: err.instancePath || "",
    message: err.message ?? "",
    keyword: err.keyword ?? "",
  }));
}

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    ...headers,
  });
  res.end(payload);
}

function sendBinary(res, status, body, headers = {}) {
  res.writeHead(status, {
    "content-type": "application/octet-stream",
    "content-length": body.byteLength,
    ...headers,
  });
  res.end(body);
}

function sendEmpty(res, status) {
  // RFC 7230 §3.3.2 forbids Content-Length on 204 (and Node skips it anyway once
  // _hasBody is false); 205 may carry Content-Length: 0.
  if (status === 204) {
    res.writeHead(status);
  } else {
    res.writeHead(status, { "content-length": "0" });
  }
  res.end();
}

function respondWithError(res, err, {
  env, exposeErrors, logger, requestId, validator, closeConnection,
}) {
  const status = err instanceof HttpError ? err.status : 500;
  const body = errorBody(err, requestId, env, exposeErrors);

  const responseValidator = validator?.responses.get(String(status));
  if (responseValidator && !responseValidator(body)) {
    logger(
      "error",
      `error response for status ${status} does not match spec: ${JSON.stringify(responseValidator.errors)}`,
    );
  }

  // When we error before the request body was read, the connection still has
  // unread bytes; respond with Connection: close so the socket is torn down and
  // does not linger half-open.
  const headers = {};
  if (closeConnection) headers["connection"] = "close";
  sendJson(res, status, body, headers);
}
