#!/usr/bin/env node
import { serve } from "../lib/index.js";

const USAGE = `Usage: clade <command> [options]

Commands:
  serve    Run one or more services by name

Run 'clade serve --help' for serve options.
`;

const SERVE_USAGE = `Usage: clade serve -n <name> [-n <name>...] [-p <port>] [--services-dir <dir>]

Options:
  -n, --name <name>        Service name (repeatable, order preserved)
  -p, --port <port>        Port to listen on (default: 4310)
      --services-dir <dir> Directory containing service folders (default: services)
  -h, --help               Show this help
`;

function fail(message) {
  console.error(message);
  process.exit(1);
}

function parseServeArgs(args) {
  const names = [];
  let port = 4310;
  let servicesDir = "services";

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
        names.push(nextValue());
        break;
      case "-p":
      case "--port": {
        const raw = nextValue();
        port = Number(raw);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          fail(`invalid port: ${raw}`);
        }
        break;
      }
      case "--services-dir":
        servicesDir = nextValue();
        break;
      case "-h":
      case "--help":
        console.log(SERVE_USAGE);
        process.exit(0);
        break;
      default:
        fail(`unknown option for serve: ${arg}\n\n${SERVE_USAGE}`);
    }
  }

  return { names, port, servicesDir };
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
    const { names, port, servicesDir } = parseServeArgs(rest);
    if (names.length === 0) {
      fail(`no service specified: use -n <name> (repeatable)\n\n${SERVE_USAGE}`);
    }

    let app;
    try {
      app = await serve({ names, port, host: "0.0.0.0", servicesDir });
    } catch (err) {
      fail(err.message);
    }

    console.log(`clade serving ${names.join(", ")} on http://0.0.0.0:${app.address().port}`);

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
    return;
  }

  fail(`unknown command: ${command}\n\n${USAGE}`);
}

main();
