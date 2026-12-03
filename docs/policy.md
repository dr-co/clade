# Policy — roles and permits

Roles and permits live in `roles.yaml`, next to `cluster.yaml`. A missing file is
not an error: the policy is empty and services that do not need permits keep
working.

```yaml
roles:
  admin:
    create_user: true
    max_projects: 100
  member:
    create_organization: true
    max_projects: 3
  guest:
    view_public: true
```

## Format

- `roles` is a mapping of role names to a mapping of permits.
- Role and permit names are non-empty `[a-z][a-z0-9_]*` strings.
- A permit value is either `true` or a non-negative integer. `false`, `null`,
  strings, negative or fractional numbers are a manifest error.

A `true` permit is a boolean capability. An integer permit is a **limit** — the
maximum number of something the role allows. `max_projects: 0` is valid and means
the role is not allowed to create any projects; it is still "the permit exists",
so `hasPermit` is true and `permitValue` is `0`.

## Access from a handler — `ctx.policy`

`ctx.policy` is the same object for every plugin, loaded once at startup:

- `role(name)` → the permits object for a role, or `undefined`.
- `hasPermit(role, name)` → whether the role has the permit.
- `permitValue(role, name)` → `true | number | undefined`.
- `version` → sha256 of the file content, as hex; use it for the `pol` claim in a
  token so a stale token can be rejected after the policy changes.

The role is always passed explicitly: `hasPermit("member", "max_projects")`. The
policy layer never decides which role to use — a service may consult two roles at
once (a platform role and an organization role) and combine them itself.

## Combining two roles

A service that has both a platform role and an organization role combines them
locally:

- boolean permits: **OR** — allowed if either role allows it;
- numeric permits: **max** — the higher limit wins.

```js
function allowed(platform, org, name) {
  const a = ctx.policy.permitValue(platform, name);
  const b = ctx.policy.permitValue(org, name);
  if (a === undefined) return b;
  if (b === undefined) return a;
  return typeof a === "number" && typeof b === "number" ? Math.max(a, b) : a || b;
}
```

## Why the check is local

Every permit decision is a read of an in-memory map built from `roles.yaml` at
startup. There is no network call and no database read, so the check is cheap and
cannot be a point of contention. Changes to permissions are a deploy: the file
changes, the process restarts, and `ctx.policy.version` changes with it.
