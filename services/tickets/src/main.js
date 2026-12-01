import { buildApp } from "@prion/service-runtime";
import { plugin } from "./plugin.js";
import { loadConfig } from "./config.js";

const config = loadConfig(process.env);
const app = buildApp({ ...config, plugins: [plugin] });

await app.listen(config.port, config.host);
console.log(`tickets listening on http://${config.host}:${app.address().port}`);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`received ${signal}, shutting down`);
  try {
    await app.close({ timeout: config.gracefulShutdownTimeout });
    process.exit(0);
  } catch (err) {
    console.error("shutdown error:", err);
    process.exit(1);
  }
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
