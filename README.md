# clade

A small runtime for services described by OpenAPI 3.1 specifications.

**Status: pre-alpha.** Nothing is published to npm yet; run from source.

## What it does

A service is a directory, not a framework:

```
services/tickets/
  service.yaml        type, dependencies, defaults
  config.schema.json  JSON Schema for the config above
  openapi.yaml        the contract
  src/handlers.js     one export per operationId
```

`clade serve` loads the requested services and runs them — all in one process,
or one per container, same code either way.

The specification is the only source of truth: routes come from `operationId`,
request defaults are applied from the schema before your handler runs, invalid
requests never reach it, and a response that does not match its declared
schema is a bug, not a silent divergence.

## Quick start

```bash
npm install
node tools/clade/bin/cli.js serve -n tickets -p 4310

curl -X POST http://127.0.0.1:4310/tickets/echo \
  -H 'content-type: application/json' \
  -d '{"count": 1}'
# {"greeting":"Привет, мир!"}
```

```bash
node tools/clade/bin/cli.js --help
node tools/clade/bin/cli.js serve --help
```

## Writing a service

`service.yaml`:

```yaml
type: plugin          # plugin only, for now
depends: []           # services this one may call
sideservices: []      # sidecars it needs
config:               # defaults, overridden per deployment
  greetingPrefix: Привет
  punctuation: "!"
```

The service name is the directory name; there is no `name` field.

`src/handlers.js`:

```js
export function echo({ body, config }) {
  return { greeting: `${config.greetingPrefix}, ${body.name}${config.punctuation}` };
}
```

`name` is already filled in from the schema default by the time the handler sees
it. Nothing else to wire: no router, no bootstrap, no server.

## Databases

A service declares what it needs in `service.yaml`; the cluster declares where
it lives in `cluster.yaml`:

```yaml
# service.yaml
databases:
  users:
    access: write          # write | read
    migrations: db/migrations
```

```yaml
# cluster.yaml
apiPrefix: /api            # optional, default /api
databases:
  users:
    type: postgresql
    master:
      url_env: DB_USERS_URL
    replicas:
      - url_env: DB_USERS_RO1_URL
```

Services are mounted under `${apiPrefix}/${serviceName}` (for example
`/api/users/...`); the service spec still describes paths without the prefix.
`/healthz` and `/readyz` stay at the host root.

Handlers get a lazy, pooled connection through `ctx.db(name)`: `write` reaches
the master and returns the real `pg.Pool`; `read` round-robins across replicas
with failover and returns a dispatcher that guarantees `query`/`connect`/`end`.
Migrations are
run with dbmate (`clade database migration create|upgrade|downgrade -n <name>`),
always against the master.

See [docs/databases.md](docs/databases.md) for the details.

## Layout

```
services/tickets/   an example service
tools/clade/        the runtime and the CLI
```

## Public API

`clade-cli` exports `buildApp`, `serve`, `HttpError` and `errorBody` from its
main entry. A handler throws `HttpError(status, code, message, details)` to
answer with a status in the unified error shape instead of a plain `500`;
`errorBody(err, requestId, env)` builds that shape and is exported for anything
that needs to format errors itself. Both are also available from the
`clade-cli/errors` subpath.

## Tests

```bash
npm test
```

Service tests run against a real HTTP server; the runtime tests cover routing,
validation, error format, limits and shutdown.
