import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SERVICE_NAME_RE = /^[a-z][a-z0-9-]*$/;

export function initCluster(cwd = process.cwd()) {
  const clusterFile = join(cwd, "cluster.yaml");
  if (existsSync(clusterFile)) {
    throw new Error("cluster.yaml already exists; nothing was created");
  }

  const servicesDir = join(cwd, "services");
  mkdirSync(servicesDir, { recursive: true });

  const created = [];

  const gitignore = join(cwd, ".gitignore");
  if (!existsSync(gitignore)) {
    writeFileSync(gitignore, "node_modules/\n.env\n*.log\ndist/\n", "utf8");
    created.push(gitignore);
  }

  const readme = join(cwd, "README.md");
  if (!existsSync(readme)) {
    writeFileSync(readme, "# cluster\n\nA clade cluster. Add a service with `clade service create <name>`.\n", "utf8");
    created.push(readme);
  }

  writeFileSync(clusterFile, "# Where each database physically lives; see docs/databases.md.\ndatabases: {}\n", "utf8");
  created.push(clusterFile);

  return created;
}

export function createService(name, { servicesDir = "services", cwd = process.cwd() } = {}) {
  if (!SERVICE_NAME_RE.test(name)) {
    throw new Error(`invalid service name "${name}": must match [a-z][a-z0-9-]*`);
  }

  const dir = join(cwd, servicesDir, name);
  if (existsSync(dir)) {
    throw new Error(`service "${name}" already exists at ${dir}; nothing was created`);
  }

  const created = [];
  const write = (rel, content) => {
    const file = join(dir, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
    created.push(file);
  };

  write("service.yaml", "type: plugin\ndepends: []\nsideservices: []\nconfig: {}\n");
  write(
    "config.schema.json",
    `${JSON.stringify({ type: "object", additionalProperties: false, properties: {} }, null, 2)}\n`,
  );
  write("openapi.yaml", `openapi: 3.1.0\ninfo:\n  title: ${name}\n  version: 0.1.0\npaths: {}\n`);
  write("src/handlers.js", "// One export per operationId, for example:\n// export async function ping({ body, config, db }) { return {}; }\n");
  write("test/.gitkeep", "");

  return created;
}
