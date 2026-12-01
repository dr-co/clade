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
  if (type !== "plugin") {
    throw new Error(`service "${name}": unknown type ${JSON.stringify(type)} (supported: plugin)`);
  }

  return {
    name,
    type,
    depends: parseStringArray(raw.depends, name, "depends"),
    sideservices: parseStringArray(raw.sideservices, name, "sideservices"),
    config: raw.config ?? {},
  };
}

function parseStringArray(value, name, field) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`service "${name}": "${field}" must be an array of strings`);
  }
  return [...value];
}
