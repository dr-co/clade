import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import Ajv from "ajv";
import { buildApp } from "./runtime/index.js";
import { loadManifest } from "./manifest.js";

export { buildApp, HttpError } from "./runtime/index.js";

const configAjv = new Ajv({ allErrors: true, useDefaults: true, strict: false });

export async function serve(options = {}) {
  const {
    names = [],
    servicesDir = "services",
    port = 4310,
    host = "127.0.0.1",
    ...buildOptions
  } = options;

  const plugins = await loadServices(names, servicesDir);
  const app = buildApp({ plugins, ...buildOptions });
  await app.listen(port, host);
  return app;
}

export async function loadServices(names, servicesDir) {
  const root = resolve(servicesDir);
  const plugins = [];
  for (const name of names) {
    plugins.push(await loadService(join(root, name), name, root));
  }
  return plugins;
}

export async function loadService(serviceDir, name, root) {
  if (!existsSync(serviceDir)) {
    throw new Error(`unknown service "${name}" in ${root}: found ${listServices(root)}`);
  }

  const manifest = loadManifest(serviceDir);
  const configSchema = readJsonFile(join(serviceDir, "config.schema.json"), name, "config.schema.json");
  const config = validateConfig(manifest.config, configSchema, name);
  const spec = readYamlFile(join(serviceDir, "openapi.yaml"), name, "openapi.yaml");
  const handlers = await importHandlers(serviceDir, name);

  return {
    name,
    spec,
    mount: `/${name}`,
    configSchema,
    config,
    needs: [],
    handlers,
  };
}

function listServices(root) {
  if (!existsSync(root)) return "(no such directory)";
  const found = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, entry.name, "service.yaml")))
    .map((entry) => entry.name)
    .sort();
  return found.length ? found.join(", ") : "(none)";
}

function validateConfig(config, schema, name) {
  const validate = configAjv.compile(schema);
  if (!validate(config)) {
    throw new Error(`service "${name}": invalid config: ${configAjv.errorsText(validate.errors)}`);
  }
  return config;
}

function readJsonFile(file, name, label) {
  if (!existsSync(file)) throw new Error(`service "${name}": missing ${label}`);
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`service "${name}": cannot parse ${label}: ${err.message}`);
  }
}

function readYamlFile(file, name, label) {
  if (!existsSync(file)) throw new Error(`service "${name}": missing ${label}`);
  try {
    return parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`service "${name}": cannot parse ${label}: ${err.message}`);
  }
}

async function importHandlers(serviceDir, name) {
  const file = join(serviceDir, "src", "handlers.js");
  if (!existsSync(file)) throw new Error(`service "${name}": missing src/handlers.js`);
  return await import(pathToFileURL(file).href);
}
