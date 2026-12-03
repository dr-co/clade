# Databases

A service declares **what it needs**; the cluster declares **where it lives**.
The two are separate files on purpose: a service and its migrations move between
clusters together, while topology stays with the deployment.

## What a service needs — `service.yaml`

```yaml
databases:
  users:
    access: write        # write | read
    migrations: db/migrations
```

- `access: write` — the service owns the schema. **Exactly one** service per
  database may have `write`; a second writer is a startup error.
- `access: read` — the service gets a replica, not a master.
- `migrations` — the path (relative to the service directory) to dbmate
  migrations. Only the write owner may carry migrations.

`databases` may be omitted entirely — a service with no databases works exactly
as before.

## Where it lives — `cluster.yaml`

```yaml
apiPrefix: /api            # optional, default /api
databases:
  users:
    type: postgresql
    master:
      url_env: DB_USERS_URL
    replicas:
      - url_env: DB_USERS_RO1_URL
      - url_env: DB_USERS_RO2_URL
```

- `apiPrefix` is the external path every service is mounted under; a service
  named `users` serves its `/ping` at `/api/users/ping`. It must start with `/`
  and not end with `/`. The service spec never mentions the prefix.
- `url_env` names an environment variable; its value is **not** read while the
  manifest is parsed. It is resolved when a connection is opened.
- Only URLs. There is deliberately no `host` / `port` / `user` decomposition.
- `type` is `postgresql` or `s3`.

## S3 storage — `cluster.yaml`

```yaml
databases:
  avatars:
    type: s3
    endpoint:
      url_env: S3_ENDPOINT
    region:
      value: ru-central1        # or url_env: S3_REGION
    bucket: backup
    directory: "prion/avatars/" # required, must end with "/"
    credentials:
      access_key_id: S3_ACCESS_KEY_ID
      secret_access_key: S3_SECRET_ACCESS_KEY
```

- `endpoint` and `region` each take exactly one of `value` (literal) or
  `url_env` (an environment variable name).
- `directory` **must** end with `/` and is not an S3 prefix: it is the fixed
  directory every key is placed under, so a service cannot read or write
  outside it. `clade test` does not rely on it either — it creates buckets by
  name.
- `credentials.access_key_id` and `credentials.secret_access_key` name
  environment variables; their values are resolved at connection time.

A service that uses an S3 database:

```yaml
databases:
  avatars:
    access: write     # write = put/delete, read = get
```

S3 databases have **no** migrations — declaring `migrations` for an `s3`
database is a startup error.

## Access to S3 in handlers — `ctx.db(name)`

```js
export async function upload(ctx) {
  await ctx.db("avatars").put("u1.jpg", bytes, { contentType: "image/jpeg" });
}

export async function download(ctx) {
  const { body, contentType } = await ctx.db("avatars").get("u1.jpg");
  return { status: 200, body, headers: { "content-type": contentType } };
}
```

- `access: write` → `get(key)`, `put(key, body, { contentType, cacheControl })`,
  `head(key)`, `delete(key)`.
- `access: read` → `get(key)`, `head(key)`.

`key` is joined onto `directory` as `directory + key`; a key that is absolute
(starts with `/`) or contains `..` is rejected, so a handler cannot escape the
directory. `put` is not a pool: it is the `@aws-sdk/client-s3` client used
directly.

## Access in handlers — `ctx.db(name)`

```js
export async function find(ctx) {
  const { rows } = await ctx.db("users").query("SELECT id, name FROM users");
  return { rows };
}
```

- `access: write` → the handle is the real `pg.Pool` for the master: the full
  pool surface is available (`query`, `connect`, `on("error")`, `totalCount`,
  `idleCount`, ...). This is what lets a library such as better-auth take the
  handle directly.
- `access: read` → the handle is a round-robin dispatcher, not a single pool:
  it guarantees `query`, `connect` and `end`, and tries the next replica when
  one is unreachable. Pool internals (`on("error")`, `totalCount`, ...) are not
  exposed there because a read handle may span several pools.

Connections are lazy: a pool is opened on first use, one per (service, database)
handle, and every pool is closed on shutdown.

## Migrations

```bash
clade database migration create -n <service>
clade database migration upgrade -n <service>
clade database migration downgrade -n <service>
```

- `create` writes a new dbmate-format migration file into the service's
  migrations directory.
- `upgrade` applies all pending migrations.
- `downgrade` rolls back **exactly one** migration.

Migrations are run by [dbmate](https://github.com/amacneil/dbmate) with
`--migration-lock --migration-lock-timeout 0`: the first process takes a
PostgreSQL lock, the rest wait and then find nothing left to do.

dbmate negotiates SSL by default, so a PostgreSQL without SSL needs
`?sslmode=disable` in the URL (for example
`postgres://user:pass@host:5432/db?sslmode=disable`).

### Why master only

The master is the single writer. A migration applied to a replica would diverge
from the master and from every other replica, and the write owner would not see
its own schema change. Migrations therefore always target the master; replicas
catch up through normal replication.

### Why exactly one downgrade step

`downgrade` rolls back one migration and nothing more. There is no "down to
version N" and no loop: rolling back several migrations at once is almost never
what you want, and a loop invites an unbounded mistake. If you need to go back
further, run `downgrade` again and watch each step.
