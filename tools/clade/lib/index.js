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
import { buildGateway } from "./gateway.js";
import {
  createMigrationFile,
  findMigrationsDatabase,
  migrationsDir,
  resolveMasterUrl,
  runDbMate,
} from "./migrations.js";

export { buildApp, HttpError, errorBody } from "./runtime/index.js";
export { buildGateway } from "./gateway.js";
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

  const services = await loadServices(names, servicesDir, apiPrefix);

  for (const service of services) {
    service.secrets = resolvePluginSecrets(service.name, service.secrets, processEnv);
  }

  let databases;
  if (services.some((service) => Object.keys(service.databases ?? {}).length > 0)) {
    if (!clusterConfig) {
      throw new Error("services require databases, but no --cluster file was provided");
    }
    databases = createDatabaseContext({ services, cluster: clusterConfig, env: processEnv });
  }

  const gateways = services.filter((service) => service.type === "gateway");
  const plugins = services.filter((service) => service.type !== "gateway");

  if (gateways.length > 0) {
    return await serveWithGateways({ gateways, plugins, databases, policy, apiPrefix, port, host, buildOptions });
  }

  const app = buildApp({ plugins, databases, policy, ...buildOptions });
  await app.listen(port, host);
  return app;
}

async function serveWithGateways({ gateways, plugins, databases, policy, apiPrefix, port, host, buildOptions }) {
  // Каждый целевой сервис живёт на своём порту; шлюз — на основном порту.
  const targets = [];
  let assignedPort = port;
  for (const plugin of plugins) {
    const targetPort = port === 0 ? 0 : assignedPort + 1;
    const app = buildApp({ plugins: [plugin], databases, policy, ...buildOptions });
    await app.listen(targetPort, host);
    assignedPort = app.address().port;
    targets.push({ name: plugin.name, port: app.address().port, app });
  }

  // Один шлюз на запуск; auth-логика придёт в шаге B, пока — config.auth.
  const gateway = gateways[0];
  const gatewayApp = buildGateway({
    apiPrefix,
    targets,
    auth: gateway.config?.auth,
    authenticate: gateway.authenticate,
    config: gateway.config,
    secrets: gateway.secrets,
  });
  await gatewayApp.listen(port, host);

  return {
    address: () => gatewayApp.address(),
    close: async () => {
      await gatewayApp.close();
      for (const target of targets) await target.app.close();
    },
  };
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
  const configSchemaFile = join(serviceDir, "config.schema.json");
  const configSchema = existsSync(configSchemaFile)
    ? readJsonFile(configSchemaFile, name, "config.schema.json")
    : { type: "object" };
  const config = validateConfig(manifest.config, configSchema, name);

  if (manifest.type === "gateway") {
    // Шлюз — это прокси, у него нет бизнес-операций: ни openapi.yaml, ни handlers.
    // Необязательный src/auth.js даёт хук аутентификации.
    const authFile = join(serviceDir, "src", "auth.js");
    const authModule = existsSync(authFile) ? await import(pathToFileURL(authFile).href) : {};
    return {
      name,
      type: "gateway",
      configSchema,
      config,
      needs: [],
      databases: manifest.databases,
      secrets: manifest.secrets,
      authenticate: typeof authModule.authenticate === "function" ? authModule.authenticate : undefined,
    };
  }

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
