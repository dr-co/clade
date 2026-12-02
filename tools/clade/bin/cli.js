#!/usr/bin/env node
import {
  serve,
  migrationCreate,
  migrationUpgrade,
  migrationDowngrade,
  initCluster,
  createService,
  runTests,
  cleanupTestCluster,
} from "../lib/index.js";

const USAGE = `Usage: clade <command> [options]

Commands:
  init                     Create a cluster skeleton in the current directory
  service create           Create a new service
  serve                    Run one or more services by name
  database migration       Manage database migrations
  test                     Run service tests against a throwaway database cluster

Run 'clade <command> --help' for details.
`;

const INIT_USAGE = `Usage: clade init

Create a cluster skeleton in the current directory: cluster.yaml, services/,
.gitignore and README.md. Existing files are never overwritten.
`;

const SERVICE_USAGE = `Usage: clade service create <name> [--services-dir <dir>]

Create services/<name>/ with service.yaml, config.schema.json, openapi.yaml,
src/handlers.js and test/.

Options:
      --services-dir <dir> Directory containing service folders (default: services)
  -h, --help               Show this help
`;

const SERVE_USAGE = `Usage: clade serve -n <name> [-n <name>...] [-p <port>] [--services-dir <dir>] [--cluster <file>]

Options:
  -n, --name <name>        Service name (repeatable, order preserved)
  -p, --port <port>        Port to listen on (default: 4310)
      --services-dir <dir> Directory containing service folders (default: services)
      --cluster <file>     Cluster topology file (default: cluster.yaml)
  -h, --help               Show this help
`;

const TEST_USAGE = `Usage: clade test [-n <service>...] [--keep] [--no-db] [--services-dir <dir>] [--cluster <file>]

Generate a throwaway postgres cluster from cluster.yaml, apply migrations,
run service tests, then tear the cluster down.

Options:
  -n, --name <name>        Test only this service (repeatable)
      --keep               Leave the generated cluster running after the run
      --no-db              Skip the database steps and just run the tests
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

function runInit(args) {
  if (args.length > 0 && (args[0] === "--help" || args[0] === "-h")) {
    console.log(INIT_USAGE);
    process.exit(0);
  }
  if (args.length > 0) {
    fail(`unknown option: ${args[0]}\n\n${INIT_USAGE}`);
  }

  try {
    for (const file of initCluster()) {
      console.log(`created ${file}`);
    }
  } catch (err) {
    fail(err.message);
  }
}

function runService(args) {
  if (args.length === 0) {
    fail(SERVICE_USAGE);
  }

  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h") {
    console.log(SERVICE_USAGE);
    process.exit(0);
  }
  if (sub !== "create") {
    fail(`unknown service subcommand: ${sub}\n\n${SERVICE_USAGE}`);
  }

  let name;
  let servicesDir = "services";
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--services-dir") {
      if (i + 1 >= rest.length) fail("option --services-dir requires a value");
      i += 1;
      servicesDir = rest[i];
    } else if (arg === "--help" || arg === "-h") {
      console.log(SERVICE_USAGE);
      process.exit(0);
    } else if (arg.startsWith("-")) {
      fail(`unknown option: ${arg}\n\n${SERVICE_USAGE}`);
    } else if (name === undefined) {
      name = arg;
    } else {
      fail(`unexpected argument: ${arg}\n\n${SERVICE_USAGE}`);
    }
  }

  if (name === undefined) {
    fail(`no service name given\n\n${SERVICE_USAGE}`);
  }

  try {
    for (const file of createService(name, { servicesDir })) {
      console.log(`created ${file}`);
    }
  } catch (err) {
    fail(err.message);
  }
}

async function runTest(args) {
  const opts = { names: [], keep: false, noDb: false, servicesDir: "services", cluster: "cluster.yaml" };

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
      case "--keep":
        opts.keep = true;
        break;
      case "--no-db":
        opts.noDb = true;
        break;
      case "--services-dir":
        opts.servicesDir = nextValue();
        break;
      case "--cluster":
        opts.cluster = nextValue();
        break;
      case "-h":
      case "--help":
        console.log(TEST_USAGE);
        process.exit(0);
        break;
      default:
        fail(`unknown option: ${arg}\n\n${TEST_USAGE}`);
    }
  }

  let testChild = null;
  let shuttingDown = false;
  const shutdown = (signal, code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`received ${signal}, shutting down`);
    if (testChild && !testChild.killed) testChild.kill("SIGTERM");
    cleanupTestCluster(process.cwd());
    process.exit(code);
  };
  process.on("SIGINT", () => shutdown("SIGINT", 130));
  process.on("SIGTERM", () => shutdown("SIGTERM", 143));

  try {
    const code = await runTests({
      names: opts.names,
      keep: opts.keep,
      noDb: opts.noDb,
      servicesDir: opts.servicesDir,
      cluster: opts.cluster,
      processEnv: process.env,
      onChild: (child) => {
        testChild = child;
      },
    });
    process.exit(code);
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

  if (command === "init") {
    runInit(rest);
    return;
  }

  if (command === "service") {
    runService(rest);
    return;
  }

  if (command === "test") {
    await runTest(rest);
    return;
  }

  fail(`unknown command: ${command}\n\n${USAGE}`);
}

main();
