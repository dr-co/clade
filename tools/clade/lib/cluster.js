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

  return { databases };
}

function parseDatabase(name, entry) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`database "${name}" must be a mapping`);
  }

  if (entry.type !== "postgresql") {
    throw new Error(`database "${name}": unsupported type ${JSON.stringify(entry.type)} (only postgresql is supported)`);
  }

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
    type: entry.type,
    master: { urlEnv: entry.master.url_env },
    replicas,
  };
}
