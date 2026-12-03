import { readFileSync, existsSync } from "node:fs";
import { basename, join } from "node:path";
import { parse } from "yaml";

const RESERVED_TYPES = new Map([
  ["image", 'reserved and not supported yet'],
  ["exec", 'reserved and not supported yet'],
]);

export function loadManifest(serviceDir) {
  const name = basename(serviceDir);
  const file = join(serviceDir, "service.yaml");

  if (!existsSync(file)) {
    throw new Error(`service "${name}": missing service.yaml`);
  }

  let raw;
  try {
    raw = parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`service "${name}": cannot parse service.yaml: ${err.message}`);
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`service "${name}": service.yaml must be a mapping`);
  }

  const type = raw.type;
  if (RESERVED_TYPES.has(type)) {
    throw new Error(`service "${name}": type "${type}" is ${RESERVED_TYPES.get(type)}`);
  }
  if (type !== "plugin" && type !== "gateway") {
    throw new Error(`service "${name}": unknown type ${JSON.stringify(type)} (supported: plugin, gateway)`);
  }

  return {
    name,
    type,
    depends: parseStringArray(raw.depends, name, "depends"),
    sideservices: parseStringArray(raw.sideservices, name, "sideservices"),
    config: raw.config ?? {},
    databases: parseDatabases(raw.databases, name),
    secrets: parseSecrets(raw.secrets, name),
  };
}

function parseSecrets(value, name) {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`service "${name}": "secrets" must be a mapping`);
  }

  const secrets = {};
  for (const [key, envVar] of Object.entries(value)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/.test(key)) {
      throw new Error(`service "${name}": secrets key "${key}" must match [a-zA-Z][a-zA-Z0-9_]*`);
    }
    if (typeof envVar !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(envVar)) {
      throw new Error(`service "${name}": secrets.${key} must name an environment variable in UPPER_SNAKE`);
    }
    secrets[key] = envVar;
  }

  return secrets;
}

function parseStringArray(value, name, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`service "${name}": "${field}" must be an array of strings`);
  }
  return [...value];
}

function parseDatabases(value, name) {
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`service "${name}": "databases" must be a mapping`);
  }

  const databases = {};
  for (const [dbName, decl] of Object.entries(value)) {
    if (decl === null || typeof decl !== "object" || Array.isArray(decl)) {
      throw new Error(`service "${name}": databases.${dbName} must be a mapping`);
    }
    if (decl.access !== "write" && decl.access !== "read") {
      throw new Error(`service "${name}": databases.${dbName}.access must be "write" or "read"`);
    }
    if (decl.migrations !== undefined && typeof decl.migrations !== "string") {
      throw new Error(`service "${name}": databases.${dbName}.migrations must be a string`);
    }
    if (decl.migrations !== undefined && decl.access !== "write") {
      throw new Error(
        `service "${name}": database "${dbName}" has migrations but access is "${decl.access}" (migrations require access: write)`,
      );
    }

    databases[dbName] = {
      access: decl.access,
      ...(decl.migrations !== undefined ? { migrations: decl.migrations } : {}),
    };
  }

  return databases;
}
