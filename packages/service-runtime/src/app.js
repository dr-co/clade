import http from "node:http";
import { randomUUID } from "node:crypto";
import Ajv from "ajv";
import { HttpError, errorBody } from "./errors.js";

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "options", "head", "trace"];

const defaultLogger = (level, message) => {
  const line = `[${level}] ${message}`;
  (level === "error" ? console.error : console.log)(line);
};

export function buildApp(config) {
  const env = config.env ?? "development";
  const logger = config.logger ?? defaultLogger;
  const plugins = config.plugins ?? [];

  assertNeedsSatisfied(plugins);
  for (const plugin of plugins) validatePluginConfig(plugin);

  const routes = buildRoutes(plugins);
  const validators = buildValidators(routes);

  const server = http.createServer((req, res) => {
    handleRequest(req, res, { env, logger, routes, validators });
  });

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
    close: () =>
      new Promise((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

function buildRoutes(plugins) {
  const routes = [];
  for (const plugin of plugins) {
    const mount = normalizeMount(plugin.mount ?? `/${plugin.name}`);
    for (const [specPath, pathItem] of Object.entries(plugin.spec?.paths ?? {})) {
      for (const method of HTTP_METHODS) {
        const operation = pathItem?.[method];
        if (operation?.operationId) {
          routes.push({
            method: method.toUpperCase(),
            path: `/${specPath.replace(/^\/+/, "")}`,
            operation,
            operationId: operation.operationId,
            plugin,
            mount,
          });
        }
      }
    }
  }
  return routes;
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

function buildValidators(routes) {
  // strict:false — the OpenAPI 3.1 Schema Object may carry annotation keywords
  // (example, discriminator, xml) that are not JSON Schema 2020-12 assertions;
  // ajv would otherwise flag them as unknown keywords.
  const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false });
  const validators = new Map();

  for (const route of routes) {
    const request = route.operation.requestBody?.content?.["application/json"];
    const response = route.operation.responses?.["200"]?.content?.["application/json"];
    validators.set(routeKey(route), {
      validateRequest: request?.schema ? ajv.compile(request.schema) : null,
      requireBody: route.operation.requestBody?.required === true,
      validateResponse: response?.schema ? ajv.compile(response.schema) : null,
    });
  }

  return validators;
}

const configAjv = new Ajv({ allErrors: true, strict: false });

function validatePluginConfig(plugin) {
  if (plugin.config === undefined || plugin.configSchema === undefined) return;
  const validate = configAjv.compile(plugin.configSchema);
  if (!validate(plugin.config)) {
    throw new Error(
      `config for plugin "${plugin.name}" is invalid: ${configAjv.errorsText(validate.errors)}`,
    );
  }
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

async function handleRequest(req, res, { env, logger, routes, validators }) {
  const requestId = `req-${randomUUID()}`;
  try {
    const method = req.method;
    const url = new URL(req.url, "http://localhost");
    const pathname = url.pathname;

    logger("info", `${method} ${pathname} request_id=${requestId}`);

    if (method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    const route = routes.find((candidate) => candidate.method === method && routePath(candidate) === pathname);
    if (!route) {
      throw new HttpError(404, "NOT_FOUND", `No route for ${method} ${pathname}`);
    }

    const validator = validators.get(routeKey(route));
    const body = await readBody(req, route);

    if (validator?.validateRequest && !validator.validateRequest(body)) {
      throw new HttpError(
        400,
        "VALIDATION_ERROR",
        "Request validation failed",
        ajvDetails(validator.validateRequest.errors),
      );
    }

    const handler = route.plugin.handlers?.[route.operationId];
    if (typeof handler !== "function") {
      throw new HttpError(500, "NO_HANDLER", `No handler registered for operationId "${route.operationId}"`);
    }

    const result = await handler({
      requestId,
      body,
      params: {},
      query: Object.fromEntries(url.searchParams),
      headers: req.headers,
    });

    if (validator?.validateResponse && !validator.validateResponse(result)) {
      throw new HttpError(
        500,
        "RESPONSE_VALIDATION_ERROR",
        "Handler returned a response that does not match the spec",
        ajvDetails(validator.validateResponse.errors),
      );
    }

    sendJson(res, 200, result);
  } catch (err) {
    sendError(res, err, env, requestId);
  }
}

async function readBody(req, route) {
  if (!route.operation.requestBody) return undefined;
  const raw = await collectBody(req);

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

function collectBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function ajvDetails(errors) {
  return (errors ?? []).map((err) => ({
    path: err.instancePath || "",
    message: err.message ?? "",
    keyword: err.keyword ?? "",
  }));
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendError(res, err, env, requestId) {
  const status = err instanceof HttpError ? err.status : 500;
  sendJson(res, status, errorBody(err, requestId, env));
}
