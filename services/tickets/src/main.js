import { buildApp } from "@prion/service-runtime";
import { plugin } from "./plugin.js";

const config = {
  plugins: [plugin],
  env: process.env.NODE_ENV ?? "development",
};

const host = process.env.HOST ?? "0.0.0.0";
const port = Number(process.env.PORT ?? 4310);

const app = buildApp(config);
await app.listen(port, host);
console.log(`tickets listening on http://${host}:${app.address().port}`);

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`received ${signal}, shutting down`);
  await app.close();
  process.exit(0);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
