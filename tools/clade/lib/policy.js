import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { parse } from "yaml";

const ROLE_PATTERN = /^[a-z][a-z0-9_]*$/;
// Пермиты могут быть с точками-разделителями сегментов (test.apply, ticket.card.open),
// но каждый сегмент — плоское имя.
const PERMIT_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;

// Загружает roles.yaml рядом с cluster.yaml. Отсутствие файла — не ошибка:
// возвращается пустая политика (сервисы без прав работают).
export function loadPolicy(path) {
  let raw = "";
  if (path && existsSync(path)) {
    raw = readFileSync(path, "utf8");
  }

  const version = createHash("sha256").update(raw).digest("hex");
  const roles = raw.trim() === "" ? {} : parseRoles(raw);

  return {
    role: (name) => roles[name],
    hasPermit: (roleName, name) => {
      const permits = roles[roleName];
      return permits !== undefined && Object.hasOwn(permits, name);
    },
    permitValue: (roleName, name) => roles[roleName]?.[name],
    version,
  };
}

function parseRoles(raw) {
  let doc;
  try {
    doc = parse(raw);
  } catch (err) {
    throw new Error(`roles.yaml: cannot parse: ${err.message}`);
  }

  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("roles.yaml must be a mapping");
  }

  const roles = doc.roles ?? {};
  if (roles === null || typeof roles !== "object" || Array.isArray(roles)) {
    throw new Error('roles.yaml: "roles" must be a mapping');
  }

  const parsed = {};
  for (const [roleName, permits] of Object.entries(roles)) {
    if (!ROLE_PATTERN.test(roleName)) {
      throw new Error(`roles.yaml: role "${roleName}" must match [a-z][a-z0-9_]*`);
    }
    if (permits === null || typeof permits !== "object" || Array.isArray(permits)) {
      throw new Error(`roles.yaml: role "${roleName}" must be a mapping of permits`);
    }

    const parsedPermits = {};
    for (const [permitName, value] of Object.entries(permits)) {
      if (!PERMIT_PATTERN.test(permitName)) {
        throw new Error(`roles.yaml: permit "${permitName}" must match [a-z][a-z0-9_]*`);
      }
      if (value === true) {
        parsedPermits[permitName] = true;
      } else if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
        parsedPermits[permitName] = value;
      } else {
        throw new Error(
          `roles.yaml: permit "${roleName}.${permitName}" must be true or a non-negative integer`,
        );
      }
    }
    parsed[roleName] = parsedPermits;
  }

  return parsed;
}
