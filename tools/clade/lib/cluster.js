import { readFileSync, existsSync } from "node:fs";
import { parse } from "yaml";

export function loadCluster(path) {
  if (!existsSync(path)) {
    throw new Error(`cluster file not found: ${path}`);
  }

  let raw;
  try {
    raw = parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`cannot parse ${path}: ${err.message}`);
  }

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`cluster file ${path} must be a mapping`);
  }

  const databases = {};
  for (const [name, entry] of Object.entries(raw.databases ?? {})) {
    databases[name] = parseDatabase(name, entry);
  }

  return { databases, apiPrefix: parseApiPrefix(raw.apiPrefix) };
}

function parseApiPrefix(value) {
  if (value === undefined) return "/api";
  if (typeof value !== "string" || !value.startsWith("/") || value.endsWith("/")) {
    throw new Error('apiPrefix must be a string starting with "/" and without a trailing slash');
  }
  return value;
}

function parseDatabase(name, entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`database "${name}" must be a mapping`);
  }

  if (entry.type === "postgresql") return parsePostgres(name, entry);
  if (entry.type === "s3") return parseS3(name, entry);
  throw new Error(`database "${name}": unsupported type ${JSON.stringify(entry.type)} (supported: postgresql, s3)`);
}

function parsePostgres(name, entry) {
  if (entry.master === null || typeof entry.master !== "object" || typeof entry.master.url_env !== "string") {
    throw new Error(`database "${name}": master.url_env is required`);
  }

  const replicas = (entry.replicas ?? []).map((replica, index) => {
    if (replica === null || typeof replica !== "object" || typeof replica.url_env !== "string") {
      throw new Error(`database "${name}": replicas[${index}].url_env is required`);
    }
    return { urlEnv: replica.url_env };
  });

  return {
    type: "postgresql",
    master: { urlEnv: entry.master.url_env },
    replicas,
  };
}

function parseS3(name, entry) {
  const endpoint = parseValueOrEnv(entry.endpoint, name, "endpoint");
  const region = parseValueOrEnv(entry.region, name, "region");

  if (typeof entry.bucket !== "string" || entry.bucket === "") {
    throw new Error(`database "${name}": bucket must be a non-empty string`);
  }
  if (typeof entry.directory !== "string" || !entry.directory.endsWith("/")) {
    throw new Error(`database "${name}": directory must be a string ending with "/"`);
  }

  const credentials = entry.credentials;
  if (
    credentials === null ||
    typeof credentials !== "object" ||
    typeof credentials.access_key_id !== "string" ||
    typeof credentials.secret_access_key !== "string"
  ) {
    throw new Error(
      `database "${name}": credentials must have access_key_id and secret_access_key (environment variable names)`,
    );
  }

  return {
    type: "s3",
    endpoint,
    region,
    bucket: entry.bucket,
    directory: entry.directory,
    credentials: {
      accessKeyIdEnv: credentials.access_key_id,
      secretAccessKeyEnv: credentials.secret_access_key,
    },
  };
}

function parseValueOrEnv(value, name, field) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`database "${name}": ${field} must be a mapping with "value" or "url_env"`);
  }
  if (typeof value.value === "string" && value.url_env === undefined) {
    return { kind: "value", value: value.value };
  }
  if (typeof value.url_env === "string" && value.value === undefined) {
    return { kind: "env", env: value.url_env };
  }
  throw new Error(`database "${name}": ${field} must have exactly one of "value" or "url_env"`);
}
