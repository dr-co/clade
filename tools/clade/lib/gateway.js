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

// Строит прокси-сервер шлюза. targets — [{ name, port }]. auth — строка токена
// (или undefined): если задан, Authorization перезаписывается на Bearer <auth>,
// входящий Authorization всегда удаляется.
export function buildGateway({ apiPrefix, targets, auth, timeoutMs = UPSTREAM_TIMEOUT_MS }) {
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
        proxy(req, res, { targetPort, targetPath: url.pathname + url.search, auth, requestId, timeoutMs });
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

function proxy(req, res, { targetPort, targetPath, auth, requestId, timeoutMs }) {
  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "authorization" || lower === "host" || HOP_BY_HOP.has(lower)) continue;
    headers[key] = value;
  }
  headers.host = `127.0.0.1:${targetPort}`;
  headers["x-request-id"] = requestId;
  if (auth) headers.authorization = `Bearer ${auth}`;

  const upstream = http.request(
    { host: "127.0.0.1", port: targetPort, method: req.method, path: targetPath, headers },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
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

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
