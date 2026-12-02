#!/usr/bin/env node
import {
  serve,
  migrationCreate,
  migrationUpgrade,
  migrationDowngrade,
} from "../lib/index.js";

const USAGE = `Usage: clade <command> [options]

Commands:
  serve                    Run one or more services by name
  database migration       Manage database migrations

Run 'clade <command> --help' for details.
`;

const SERVE_USAGE = `Usage: clade serve -n <name> [-n <name>...] [-p <port>] [--services-dir <dir>] [--cluster <file>]

Options:
  -n, --name <name>        Service name (repeatable, order preserved)
  -p, --port <port>        Port to listen on (default: 4310)
      --services-dir <dir> Directory containing service folders (default: services)
      --cluster <file>     Cluster topology file (default: cluster.yaml)
  -h, --help               Show this help
`;

const DATABASE_USAGE = `Usage: clade database migration <create|upgrade|downgrade> -n <service> [options]

Subcommands:
  create                    Create a new migration file
  upgrade                   Apply pending migrations to the master
  downgrade                 Roll back exactly one migration

Run 'clade database migration <subcommand> --help' for details.
`;

const MIGRATION_USAGE = `Usage: clade database migration <create|upgrade|downgrade> -n <service> [options]

Options:
  -n, --name <name>        Service name
      --services-dir <dir> Directory containing service folders (default: services)
      --cluster <file>     Cluster topology file (default: cluster.yaml; upgrade/downgrade only)
  -h, --help               Show this help
`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseOptions(args, { usage, port = false }) {
  const opts = { names: [], servicesDir: "services", cluster: "cluster.yaml", port: 4310 };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const nextValue = () => {
      if (i + 1 >= args.length) fail(`option ${arg} requires a value`);
      i += 1;
      return args[i];
    };

    switch (arg) {
      case "-n":
      case "--name":
        opts.names.push(nextValue());
        break;
      case "--services-dir":
        opts.servicesDir = nextValue();
        break;
      case "--cluster":
        opts.cluster = nextValue();
        break;
      case "-p":
      case "--port": {
        if (!port) fail(`unknown option: ${arg}\n\n${usage}`);
        const raw = nextValue();
        opts.port = Number(raw);
        if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
          fail(`invalid port: ${raw}`);
        }
        break;
      }
      case "-h":
      case "--help":
        console.log(usage);
        process.exit(0);
        break;
      default:
        fail(`unknown option: ${arg}\n\n${usage}`);
    }
  }

  return opts;
}

async function runServe(args) {
  const opts = parseOptions(args, { usage: SERVE_USAGE, port: true });
  if (opts.names.length === 0) {
    fail(`no service specified: use -n <name> (repeatable)\n\n${SERVE_USAGE}`);
  }

  let app;
  try {
    app = await serve({
      names: opts.names,
      port: opts.port,
      host: "0.0.0.0",
      servicesDir: opts.servicesDir,
      cluster: opts.cluster,
      processEnv: process.env,
    });
  } catch (err) {
    fail(err.message);
  }

  console.log(`clade serving ${opts.names.join(", ")} on http://0.0.0.0:${app.address().port}`);

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`received ${signal}, shutting down`);
    await app.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

function runDatabase(args) {
  if (args.length === 0) {
    fail(DATABASE_USAGE);
  }

  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h") {
    console.log(DATABASE_USAGE);
    process.exit(0);
  }
  if (sub !== "migration") {
    fail(`unknown database subcommand: ${sub}\n\n${DATABASE_USAGE}`);
  }

  if (rest.length === 0) {
    fail(MIGRATION_USAGE);
  }

  const [action, ...actionArgs] = rest;
  if (action === "--help" || action === "-h") {
    console.log(MIGRATION_USAGE);
    process.exit(0);
  }
  if (!["create", "upgrade", "downgrade"].includes(action)) {
    fail(`unknown migration action: ${action}\n\n${MIGRATION_USAGE}`);
  }

  const opts = parseOptions(actionArgs, { usage: MIGRATION_USAGE });
  if (opts.names.length !== 1) {
    fail(`exactly one -n <service> is required\n\n${MIGRATION_USAGE}`);
  }

  try {
    if (action === "create") {
      const file = migrationCreate({ serviceName: opts.names[0], servicesDir: opts.servicesDir });
      console.log(`created ${file}`);
    } else if (action === "upgrade") {
      migrationUpgrade({
        serviceName: opts.names[0],
        servicesDir: opts.servicesDir,
        cluster: opts.cluster,
        processEnv: process.env,
      });
      console.log(`upgraded ${opts.names[0]}`);
    } else {
      migrationDowngrade({
        serviceName: opts.names[0],
        servicesDir: opts.servicesDir,
        cluster: opts.cluster,
        processEnv: process.env,
      });
      console.log(`downgraded ${opts.names[0]}`);
    }
  } catch (err) {
    fail(err.message);
  }
}

async function main() {
  const argv = process.argv.slice(2);

  if (argv.length === 0) {
    console.error(USAGE);
    process.exit(1);
  }

  const [command, ...rest] = argv;

  if (command === "--help" || command === "-h") {
    console.log(USAGE);
    process.exit(0);
  }

  if (command === "serve") {
    await runServe(rest);
    return;
  }

  if (command === "database") {
    runDatabase(rest);
    return;
  }

  fail(`unknown command: ${command}\n\n${USAGE}`);
}

main();
