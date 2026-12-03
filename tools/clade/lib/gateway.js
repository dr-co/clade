import http from "node:http";
import { randomUUID } from "node:crypto";

const UPSTREAM_TIMEOUT_MS = 30000;

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "content-length",
]);

// Строит прокси-сервер шлюза. targets — [{ name, port }]. authenticate — хук
// сервиса (src/auth.js): вызывается на каждый проксируемый запрос; его
// authorization уходит в upstream, cookies — клиенту, reject — ответ без
// проксирования. Без хука можно задать статический auth (Bearer).
export function buildGateway({ apiPrefix, targets, auth, authenticate, config = {}, secrets = {}, timeoutMs = UPSTREAM_TIMEOUT_MS }) {
  const routes = new Map(targets.map((target) => [target.name, target.port]));
  const prefix = `${apiPrefix.replace(/\/$/, "")}/`;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://gateway.internal");
    const requestId = req.headers["x-request-id"] ?? randomUUID();

    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/readyz") {
      sendJson(res, 200, { status: "ready" });
      return;
    }

    if (url.pathname.startsWith(prefix)) {
      const rest = url.pathname.slice(prefix.length);
      const slash = rest.indexOf("/");
      const serviceName = slash === -1 ? rest : rest.slice(0, slash);
      const targetPort = routes.get(serviceName);
      if (targetPort !== undefined) {
        await proxy(req, res, {
          targetPort,
          targetPath: url.pathname + url.search,
          auth,
          authenticate,
          config,
          secrets,
          routes,
          apiPrefix,
          method: req.method,
          path: url.pathname,
          requestId,
          timeoutMs,
        });
        return;
      }
    }

    sendJson(res, 404, {
      error: { code: "NOT_FOUND", message: `No route for ${req.method} ${url.pathname}`, request_id: requestId },
    });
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
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

async function proxy(req, res, { targetPort, targetPath, auth, authenticate, config, secrets, routes, apiPrefix, method, path, requestId, timeoutMs }) {
  let outgoingAuth;
  let responseCookies = [];

  if (authenticate) {
    let result;
    try {
      result = await authenticate({
        headers: req.headers,
        cookies: parseCookies(req.headers.cookie),
        path,
        method,
        config,
        secrets,
        targets: Object.fromEntries(routes),
        apiPrefix,
      });
    } catch (err) {
      console.error("[gateway] auth hook failed:", err?.message ?? err);
      sendJson(res, 500, {
        error: { code: "INTERNAL", message: "auth hook failed", request_id: requestId },
      });
      return;
    }

    if (result?.reject) {
      sendJson(res, result.reject.status, {
        error: { code: result.reject.code, message: result.reject.message, request_id: requestId },
      });
      return;
    }

    outgoingAuth = result?.authorization;
    responseCookies = result?.cookies ?? [];
  } else if (auth) {
    outgoingAuth = `Bearer ${auth}`;
  }

  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "host" || HOP_BY_HOP.has(lower)) continue;
    headers[key] = value;
  }
  headers.host = `127.0.0.1:${targetPort}`;
  headers["x-request-id"] = requestId;
  if (outgoingAuth) headers.authorization = outgoingAuth;

  const upstream = http.request(
    { host: "127.0.0.1", port: targetPort, method: req.method, path: targetPath, headers },
    (upstreamRes) => {
      const outHeaders = { ...upstreamRes.headers };
      if (responseCookies.length > 0) {
        const existing = outHeaders["set-cookie"] ? [].concat(outHeaders["set-cookie"]) : [];
        outHeaders["set-cookie"] = [...existing, ...responseCookies];
      }
      res.writeHead(upstreamRes.statusCode ?? 502, outHeaders);
      upstreamRes.pipe(res);
    },
  );

  upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error("upstream timeout")));
  upstream.on("error", () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    sendJson(res, 502, {
      error: { code: "BAD_GATEWAY", message: "upstream service did not respond", request_id: requestId },
    });
  });

  req.pipe(upstream);
}

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key) cookies[key] = part.slice(eq + 1).trim();
  }
  return cookies;
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
