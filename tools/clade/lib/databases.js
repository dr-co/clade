import pg from "pg";

const { Pool } = pg;

export function resolveDatabaseUrls(cluster, env = {}) {
  const out = {};
  for (const [name, db] of Object.entries(cluster?.databases ?? {})) {
    out[name] = {
      type: db.type,
      master: env[db.master.urlEnv],
      replicas: (db.replicas ?? []).map((replica) => env[replica.urlEnv]),
    };
  }
  return out;
}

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
  const urls = resolveDatabaseUrls(cluster, env);

  // Fail fast on a missing cluster entry; the URL value itself is resolved
  // lazily, at connection time, from the env object.
  for (const service of services) {
    for (const dbName of Object.keys(service.databases ?? {})) {
      if (!urls[dbName]) {
        throw new Error(`service "${service.name}" needs database "${dbName}", but cluster.yaml does not define it`);
      }
    }
  }

  const handles = new Map();
  const pools = new Set();

  function poolFor(url, label) {
    if (!url) throw new Error(`${label}: database URL is not set`);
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

    const topology = urls[dbName];
    const handle = decl.access === "write" ? writeHandle(topology) : readHandle(topology);
    handles.set(key, handle);
    return handle;
  }

  function writeHandle(topology) {
    const pool = poolFor(topology.master, `master for database`);
    return { query: (text, params) => pool.query(text, params) };
  }

  function readHandle(topology) {
    const targets = topology.replicas?.length ? topology.replicas : [topology.master];
    const replicaPools = targets.map((url, index) => poolFor(url, `replica ${index}`));
    let next = 0;

    return {
      query: async (text, params) => {
        let lastError;
        for (let attempt = 0; attempt < replicaPools.length; attempt += 1) {
          const index = (next + attempt) % replicaPools.length;
          try {
            const result = await replicaPools[index].query(text, params);
            next = (index + 1) % replicaPools.length;
            return result;
          } catch (err) {
            lastError = err;
            if (!isConnectionError(err)) throw err;
          }
        }
        throw lastError;
      },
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
