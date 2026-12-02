# Secrets

A service sometimes needs values that must not live in `service.yaml`, because
that file is committed to git: a better-auth secret, a Google OAuth client
secret, a webhook signing key. The manifest names the environment variable; the
value itself arrives from the environment.

```yaml
# services/<name>/service.yaml
secrets:
  authSecret: BETTER_AUTH_SECRET
  googleClientSecret: GOOGLE_CLIENT_SECRET
```

- The key is the name the handler sees (`ctx.secrets.authSecret`); it must match
  `[a-zA-Z][a-zA-Z0-9_]*`.
- The value is the environment variable name, in `UPPER_SNAKE`.
- A secret whose variable is not set is a startup error: the service does not
  half-start and find out later.

In a handler:

```js
export async function sign(ctx) {
  const { authSecret } = ctx.secrets;
  return { ok: Boolean(authSecret) };
}
```

Secrets are resolved once at startup and passed through `ctx.secrets`. Their
values are never written to logs, error messages, or validation `details`.

## Why not `url_env`?

Both mechanisms are "the manifest names a variable, the environment provides the
value", but they describe different things:

- `url_env` lives in `cluster.yaml` and describes **connections** — where a
  database physically is. Topology is a property of the cluster, not of any one
  service, and every service that talks to a database shares that wiring.
- `secrets` lives in `service.yaml` and describes **credentials the service
  itself needs**. They belong to the service and travel with it when it moves
  between clusters, exactly like its schema and migrations do.

Keeping the two separate means a deployment can rewire databases without
touching a service, and a service can declare its own secrets without a cluster
knowing what they are.
