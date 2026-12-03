import pg from "pg";
import { S3Client, GetObjectCommand, PutObjectCommand, HeadObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";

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

  // Fail fast on a missing cluster entry; the URL/credentials values themselves
  // are resolved lazily, at connection time, from the env object.
  for (const service of services) {
    for (const dbName of Object.keys(service.databases ?? {})) {
      const topology = cluster?.databases?.[dbName];
      if (!topology) {
        throw new Error(`service "${service.name}" needs database "${dbName}", but cluster.yaml does not define it`);
      }
      if (topology.type === "s3" && service.databases[dbName].migrations) {
        throw new Error(`service "${service.name}": database "${dbName}" is s3 and cannot have migrations`);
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
    const handle =
      topology.type === "s3"
        ? s3Handle(dbName, topology, env, decl.access)
        : decl.access === "write"
          ? writeHandle(dbName, topology)
          : readHandle(dbName, topology);
    handles.set(key, handle);
    return handle;
  }

  function writeHandle(dbName, topology) {
    // A writer gets the real pg.Pool, so libraries can use pool.query / pool.connect directly.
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

function resolveValue(spec, env, dbName, field) {
  if (spec.kind === "value") return spec.value;
  const value = env[spec.env];
  if (!value) throw new Error(`database "${dbName}": environment variable ${spec.env} (${field}) is not set`);
  return value;
}

export function joinS3Key(directory, key) {
  if (typeof key !== "string" || key.length === 0) {
    throw new Error("S3 key must be a non-empty string");
  }
  if (key.startsWith("/")) {
    throw new Error(`S3 key must be relative, not absolute: ${key}`);
  }
  if (key.split("/").includes("..")) {
    throw new Error(`S3 key must not contain "..": ${key}`);
  }
  return `${directory}${key}`;
}

function s3Handle(dbName, topology, env, access) {
  const client = new S3Client({
    endpoint: resolveValue(topology.endpoint, env, dbName, "endpoint"),
    region: resolveValue(topology.region, env, dbName, "region"),
    forcePathStyle: true,
    credentials: {
      accessKeyId: env[topology.credentials.accessKeyIdEnv] ?? "",
      secretAccessKey: env[topology.credentials.secretAccessKeyEnv] ?? "",
    },
  });

  const keyOf = (key) => joinS3Key(topology.directory, key);

  async function get(key) {
    const out = await client.send(new GetObjectCommand({ Bucket: topology.bucket, Key: keyOf(key) }));
    const body = Buffer.from(await out.Body.transformToByteArray());
    return {
      body,
      contentType: out.ContentType ?? undefined,
      cacheControl: out.CacheControl ?? undefined,
      etag: out.ETag ?? undefined,
    };
  }

  async function put(key, body, { contentType, cacheControl } = {}) {
    await client.send(
      new PutObjectCommand({
        Bucket: topology.bucket,
        Key: keyOf(key),
        Body: body,
        ...(contentType !== undefined ? { ContentType: contentType } : {}),
        ...(cacheControl !== undefined ? { CacheControl: cacheControl } : {}),
      }),
    );
  }

  async function head(key) {
    const out = await client.send(new HeadObjectCommand({ Bucket: topology.bucket, Key: keyOf(key) }));
    return {
      contentType: out.ContentType ?? undefined,
      contentLength: out.ContentLength ?? undefined,
      etag: out.ETag ?? undefined,
    };
  }

  async function remove(key) {
    await client.send(new DeleteObjectCommand({ Bucket: topology.bucket, Key: keyOf(key) }));
  }

  // write = put/delete, read = get. Both also need head/get for serving.
  return access === "write" ? { get, put, head, delete: remove } : { get, head };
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
