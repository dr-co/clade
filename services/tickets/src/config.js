function intFromEnv(value, fallback) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(env = process.env) {
  return {
    env: env.NODE_ENV ?? "production",
    host: env.HOST ?? "0.0.0.0",
    port: intFromEnv(env.PORT, 4310),
    maxBodySize: intFromEnv(env.MAX_BODY_SIZE_BYTES, 1024 * 1024),
    requestTimeout: intFromEnv(env.REQUEST_TIMEOUT_MS, 300_000),
    headersTimeout: intFromEnv(env.HEADERS_TIMEOUT_MS, 60_000),
    keepAliveTimeout: intFromEnv(env.KEEP_ALIVE_TIMEOUT_MS, 5_000),
    gracefulShutdownTimeout: intFromEnv(env.GRACEFUL_SHUTDOWN_TIMEOUT_MS, 10_000),
    idleTimeout: intFromEnv(env.IDLE_TIMEOUT_MS, 30_000),
  };
}
