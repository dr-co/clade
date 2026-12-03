import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import Ajv from "ajv";
import { buildApp } from "./runtime/index.js";
import { loadManifest } from "./manifest.js";
import { loadCluster } from "./cluster.js";
import { createDatabaseContext } from "./databases.js";
import { loadPolicy } from "./policy.js";
import {
  createMigrationFile,
  findMigrationsDatabase,
  migrationsDir,
  resolveMasterUrl,
  runDbMate,
} from "./migrations.js";

export { buildApp, HttpError, errorBody } from "./runtime/index.js";
export { loadManifest } from "./manifest.js";
export { loadCluster } from "./cluster.js";
export { loadPolicy } from "./policy.js";
export { createDatabaseContext, joinS3Key } from "./databases.js";
export { initCluster, createService } from "./scaffold.js";
export {
  runTests,
  generateTestFiles,
  testEnvContent,
  collectServiceNames,
  serviceHasMigrations,
  cleanupTestCluster,
} from "./test.js";

const configAjv = new Ajv({ allErrors: true, useDefaults: true, strict: false });

export async function serve(options = {}) {
  const {
    names = [],
    servicesDir = "services",
    port = 4310,
    host = "127.0.0.1",
    cluster,
    processEnv = {},
    ...buildOptions
  } = options;

  const clusterConfig = cluster && existsSync(cluster) ? loadCluster(cluster) : null;
  const apiPrefix = clusterConfig?.apiPrefix ?? "/api";
  const policy = loadPolicy(cluster ? join(dirname(cluster), "roles.yaml") : null);

  const plugins = await loadServices(names, servicesDir, apiPrefix);

  for (const plugin of plugins) {
    plugin.secrets = resolvePluginSecrets(plugin.name, plugin.secrets, processEnv);
  }

  let databases;
  if (plugins.some((plugin) => Object.keys(plugin.databases ?? {}).length > 0)) {
    if (!clusterConfig) {
      throw new Error("services require databases, but no --cluster file was provided");
    }
    databases = createDatabaseContext({ services: plugins, cluster: clusterConfig, env: processEnv });
  }

  const app = buildApp({ plugins, databases, policy, ...buildOptions });
  await app.listen(port, host);
  return app;
}

export async function loadServices(names, servicesDir, apiPrefix = "/api") {
  const root = resolve(servicesDir);
  const plugins = [];
  for (const name of names) {
    plugins.push(await loadService(join(root, name), name, root, apiPrefix));
  }
  return plugins;
}

export async function loadService(serviceDir, name, root, apiPrefix = "/api") {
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
    mount: `${apiPrefix}/${name}`,
    configSchema,
    config,
    needs: [],
    handlers,
    databases: manifest.databases,
    secrets: manifest.secrets,
  };
}

function resolvePluginSecrets(serviceName, declaration, env) {
  const resolved = {};
  for (const [secretName, envVar] of Object.entries(declaration ?? {})) {
    const value = env[envVar];
    if (value === undefined || value === "") {
      throw new Error(`secret "${secretName}" needs environment variable ${envVar}`);
    }
    resolved[secretName] = value;
  }
  return resolved;
}

export function migrationCreate({ serviceName, servicesDir = "services" }) {
  const root = resolve(servicesDir);
  const serviceDir = serviceDirFor(serviceName, root);
  const manifest = loadManifest(serviceDir);
  const { decl } = findMigrationsDatabase(manifest);
  return createMigrationFile(migrationsDir(serviceDir, decl));
}

export function migrationUpgrade({ serviceName, servicesDir = "services", cluster, processEnv = {} }) {
  const root = resolve(servicesDir);
  const serviceDir = serviceDirFor(serviceName, root);
  const manifest = loadManifest(serviceDir);
  const { dbName, decl } = findMigrationsDatabase(manifest);
  const url = resolveMasterUrl(loadCluster(cluster), dbName, processEnv);
  return runDbMate({ migrationsDir: migrationsDir(serviceDir, decl), url, command: "up" });
}

export function migrationDowngrade({ serviceName, servicesDir = "services", cluster, processEnv = {} }) {
  const root = resolve(servicesDir);
  const serviceDir = serviceDirFor(serviceName, root);
  const manifest = loadManifest(serviceDir);
  const { dbName, decl } = findMigrationsDatabase(manifest);
  const url = resolveMasterUrl(loadCluster(cluster), dbName, processEnv);
  return runDbMate({ migrationsDir: migrationsDir(serviceDir, decl), url, command: "down" });
}

function serviceDirFor(name, root) {
  const dir = join(root, name);
  if (!existsSync(dir)) {
    throw new Error(`unknown service "${name}" in ${root}: found ${listServices(root)}`);
  }
  return dir;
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
