import pg from "pg";

const { Pool } = pg;

export function assertSingleWriter(services) {
  const writers = new Map();
  for (const service of services) {
    for (const [dbName, decl] of Object.entries(service.databases ?? {})) {
      if (decl.access === "write") {
        const existing = writers.get(dbName);
        if (existing) {
          throw new Error(
            `database "${dbName}" has two writers: "${existing}" and "${service.name}" (exactly one service per database may have access: write)`,
          );
        }
        writers.set(dbName, service.name);
      }
    }
  }
}

export function createDatabaseContext({ services, cluster, env = {} }) {
  assertSingleWriter(services);

  // Fail fast on a missing cluster entry; the URL value itself is resolved
  // lazily, at connection time, from the env object.
  for (const service of services) {
    for (const dbName of Object.keys(service.databases ?? {})) {
      if (!cluster?.databases?.[dbName]) {
        throw new Error(`service "${service.name}" needs database "${dbName}", but cluster.yaml does not define it`);
      }
    }
  }

  const handles = new Map();
  const pools = new Set();

  function poolFor(dbName, urlEnv) {
    const url = env[urlEnv];
    if (!url) {
      throw new Error(`database "${dbName}": environment variable ${urlEnv} is not set`);
    }
    const pool = new Pool({ connectionString: url });
    pools.add(pool);
    return pool;
  }

  function db(serviceName, dbName) {
    const key = `${serviceName}\u0000${dbName}`;
    if (handles.has(key)) return handles.get(key);

    const service = services.find((candidate) => candidate.name === serviceName);
    const decl = service?.databases?.[dbName];
    if (!decl) throw new Error(`service "${serviceName}" has no database "${dbName}"`);

    const topology = cluster.databases[dbName];
    const handle = decl.access === "write" ? writeHandle(dbName, topology) : readHandle(dbName, topology);
    handles.set(key, handle);
    return handle;
  }

  function writeHandle(dbName, topology) {
    // A writer gets the real pg.Pool, so libraries like better-auth can use
    // pool.query / pool.connect directly.
    return poolFor(dbName, topology.master.urlEnv);
  }

  function readHandle(dbName, topology) {
    const targets = topology.replicas?.length ? topology.replicas : [topology.master];
    const replicaPools = targets.map((replica) => poolFor(dbName, replica.urlEnv));
    let next = 0;

    async function pick(action) {
      let lastError;
      for (let attempt = 0; attempt < replicaPools.length; attempt += 1) {
        const index = (next + attempt) % replicaPools.length;
        try {
          const result = await action(replicaPools[index]);
          next = (index + 1) % replicaPools.length;
          return result;
        } catch (err) {
          lastError = err;
          if (!isConnectionError(err)) throw err;
        }
      }
      throw lastError;
    }

    return {
      query: (text, params) => pick((pool) => pool.query(text, params)),
      connect: () => pick((pool) => pool.connect()),
      end: () => Promise.all(replicaPools.map((pool) => pool.end().catch(() => {}))),
    };
  }

  function close() {
    return Promise.all([...pools].map((pool) => pool.end().catch(() => {})));
  }

  return { db, close };
}

function isConnectionError(err) {
  // A query rejected by the server carries a 5-character SQLSTATE code
  // (for example 42P01). Anything else — ECONNREFUSED, timeouts, a pool
  // AggregateError — is a connection-level failure worth retrying on another
  // replica.
  const code = err?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) return false;
  return true;
}
