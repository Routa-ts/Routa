# Routa full API showcase

A runnable showcase of Routa's public application features. It combines a hand-owned runtime API with an isolated, reproducible OpenAPI scaffold fixture.

Run commands from the repository root unless a command starts with `cd examples/full-api`.

## Start the API

```sh
pnpm install
cd examples/full-api
export ROUTA_DEMO_SESSION_SECRET=dev-secret
pnpm dev
```

`pnpm dev` validates the route graph, regenerates `.routa/routes.gen.ts`, typechecks, and starts the server. The default config binds `127.0.0.1:3000`.

Runtime configuration is executable and typed in `src/routa.ts`:

- `host` and `port` provide application defaults.
- `HOST=0.0.0.0 PORT=4000 pnpm dev` demonstrates runtime environment overrides.
- `src/logger.ts` creates the application's shared logger with `createLogger({ sink })`. The sink forwards each event, already redacted and escaped by Routa, to Pino, keeping the event data under `data` so a field such as `level` cannot replace Pino's own. `pnpm pino:exercise` builds the logger through the same `createAppLogger` factory, captures what Pino writes, and asserts that line and that `LOG_LEVEL` alone decides which levels pass. It then starts this application through the generated `createTestApp` in a child process, with Pino writing production JSON, sends one request that creates a project, and asserts the events Pino wrote. Pino is an example dependency, not part of Routa's contract, and the application owns its destination, buffering, and shutdown. Development uses `pino-pretty` for readable terminal output; `NODE_ENV=production pnpm start` keeps structured JSON for log collectors.
- `src/routa.ts` configures that logger, and `src/services.ts` imports it directly: the project catalog logs `projects.catalog_ready` through a child with a `service` binding and no request identity. Request work passes `ctx.logger` instead, as `ProjectAudit.flush` does, so `projects.created` carries the request's `requestId` and `correlationId`. `pnpm pino:exercise` checks both events as the real catalog and projects route write them to Pino.
- Every response carries `x-request-id`, a UUID Routa generates for the request; a client-sent `x-request-id` never replaces it. `correlation: true` also accepts one valid `x-correlation-id`, exposes it as `ctx.correlationId`, and echoes it. `pnpm auth:exercise` checks both on every authentication case.
- `LOG_LEVEL=debug pnpm dev` sets the shared logger's minimum level.
- `ROUTA_DEMO_LOGGER=off pnpm dev` demonstrates `logger: false`; routes still receive a typed no-op `ctx.logger` and do not need conditional logging code. Modules that import the shared logger keep writing through it.
- `ROUTA_DEMO_LOGGER_SHOWCASE=on` explicitly enables the dedicated logger exercise route; it returns `403` by default so normal runs cannot emit demonstration `error` or `fatal` events.
- `lifecycleHeaders: true` emits deprecation, sunset, and replacement headers.

## Feature map

| Public feature                                                          | Concrete example                                                                                           |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Typed route contracts and validated results                             | Every file in `src/routes`; `GET /showcase/:itemId` has route-owned `success` and `notFound` results       |
| GET, POST, PUT, PATCH, DELETE, HEAD                                     | Application-owned contracts; `src/routes/showcase/$itemId/route.ts` adds PUT and explicit HEAD             |
| Automatic OPTIONS and derived `Allow`                                   | `OPTIONS /showcase/:itemId` advertises GET, HEAD, OPTIONS, and PUT                                         |
| 200, 201, 204, 400, 401, 403, 404, 405, 406, 415                        | Runnable requests below                                                                                    |
| Params, query, headers, cookies, JSON body                              | Project, session, audit, and showcase routes                                                               |
| Zod parsing and coercion                                                | `verbose` uses `z.stringbool()`; scaffold query parameters generate boolean/number coercion                |
| Group, segment, route, and method middleware                            | `(private)`, `admin`, tenant, and project contracts                                                        |
| Generated request identity and correlation                              | `x-request-id` on every response, `correlation: true` in `src/routa.ts`, and `pnpm auth:exercise`          |
| Middleware `requires`, `provides`, typed rejects, security, permissions | `src/middleware` and private route graph                                                                   |
| Authentication: principal union, Bearer, API key, session, custom       | `src/routa.ts`, `src/identities.ts`, `GET /whoami`, and `pnpm auth:exercise`                               |
| Inherited, nested, and method-level `requireAuth`                       | `(private)/middleware.ts`, `(private)/tenants/$tenantId/middleware.ts`, `admin/reports.ts`                 |
| Typed application services                                              | `src/services.ts` declares `AppServices`; project routes call `ctx.services.projects`                      |
| Route-file and method services                                          | The projects route file builds `tenantProjects` per request; its `POST` adds `audit` with cleanup          |
| Middleware service requirements                                         | `withProjectList` in `src/middleware/projects.ts` requires `tenantProjects` on the projects `GET`          |
| Generated test application                                              | `.routa/testing.gen.ts` exports `createTestApp` and a `ServicesFactory` type per services scope            |
| Response cookies set and cleared through `createCookie` handles         | `src/cookies.ts`; `POST` and `DELETE /auth/session`                                                        |
| Bodyless outcomes                                                       | `DELETE /auth/session`, project `DELETE`, and showcase `HEAD` return `204` with no body                    |
| `Fields()` and `Sort()` query helpers                                   | `GET /tenants/:tenantId/projects`                                                                          |
| Directory, flat, dynamic-flat, group, and dynamic-segment routing       | `status/route.ts`, `legacy.ts`, `legacy.$id.ts`, `(private)`, `$tenantId`                                  |
| Local and absolute-URL deprecation replacements                         | `/legacy` points to `/status`; `/legacy/:id` points to a reserved `.invalid` external URL                  |
| Host, port, env overrides, disabled logger, Pino sink                   | `src/routa.ts`, `src/logger.ts`, and start commands above                                                  |
| Cancellable work                                                        | `GET /admin/reports` forwards `ctx.signal`; a `startServer` executable cancels it at the shutdown deadline |
| Complete typed logger in route context and a shared imported logger     | `POST /logger-showcase`, `pnpm logger:exercise`, and the project catalog in `src/services.ts`              |
| OpenAPI drift and breaking-change baseline                              | `.routa/openapi-baseline.json` and scripts below                                                           |
| Safe scaffold preview/update with manifest ownership                    | `scaffold/openapi.yaml` and `scaffold/.routa/manifest.json`                                                |
| Scaffolded formats, nullable values, maps, unions, const                | `scaffold/src/routes/catalog/items/$itemId/schemas.ts`                                                     |
| CLI validation, generation, build, route reference                      | `check`, `generate`, `build`, `routes`, and `routes:json` scripts                                          |

## Route layout

```txt
src/routes/
  status/route.ts
  whoami/route.ts                        # public: anonymous or authenticated ctx.auth
  auth/session/route.ts                  # POST sign-in, DELETE sign-out
  demo/route.ts
  logger-showcase/route.ts             # opt-in RoutaLogger capability exercise
  showcase/$itemId/route.ts              # GET, PUT, HEAD; OPTIONS is automatic
  legacy.ts                               # flat route; local replacement
  legacy.$id.ts                           # dynamic flat route; external replacement
  (private)/
    middleware.ts                         # requireAuth(): any scheme
    admin/
      middleware.ts
      audit-events/route.ts
      reports.ts                          # nested flat route; Bearer-only method
    tenants/$tenantId/
      middleware.ts                       # requireAuth: session or serviceKey
      projects/route.ts                   # GET, POST
      projects/$projectId/route.ts        # GET, PATCH, DELETE
```

## Exercise the runtime

Mint signed session cookies:

```sh
cd examples/full-api
export ROUTA_DEMO_SESSION_SECRET=dev-secret
SESSION=$(node scripts/mint-session.mjs admin)
WRITER=$(node scripts/mint-session.mjs acme:writer)
```

Public routes, route-owned results, and content negotiation:

```sh
curl -s http://127.0.0.1:3000/status
curl -s -H 'Accept: application/problem+json' http://127.0.0.1:3000/demo
curl -s 'http://127.0.0.1:3000/showcase/item-1?verbose=true'       # 200 success
curl -s -i http://127.0.0.1:3000/showcase/missing                  # 404 notFound
```

Both showcase requests emit a route-owned `showcase.item_read` info event through the configured `ctx.logger`, followed by Routa's `http.response.prepared` event. The same configured logger instance is used for both paths. `RoutaLogger` supports `trace`, `debug`, `info`, `warn`, `error`, `fatal`, and a `silent` no-op, plus child bindings and level checks. Every event passes through Routa's redaction before the Pino sink receives it.

### Exercise every logger capability

The dedicated `POST /logger-showcase` route keeps deliberate log-level demonstrations away from normal application endpoints. It is disabled by default. Start it locally with the lowest level enabled:

```sh
cd examples/full-api
export ROUTA_DEMO_SESSION_SECRET=dev-secret
ROUTA_DEMO_LOGGER_SHOWCASE=on LOG_LEVEL=trace pnpm dev
```

In another terminal, run the local-only exercise script:

```sh
cd examples/full-api
pnpm logger:exercise
```

The script sends one request for each capability:

| Capability                                         | Concrete behavior                                                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `log`                                              | Sends a complete structured Routa event at `info`.                                                                   |
| `trace`, `debug`, `info`, `warn`, `error`, `fatal` | Calls the matching typed method with event name, message, and structured data.                                       |
| `silent`                                           | Calls the typed no-op; no route-owned event is emitted, though Routa's `http.response.prepared` event still appears. |
| `child`                                            | Derives a logger carrying a `showcase` binding beside the `requestId` that `ctx.logger` already binds.               |
| `bindings`                                         | Reads the child bindings and returns only confirmation booleans, never backend-owned process or host fields.         |
| `isLevelEnabled`                                   | Checks the requested level; the response shows both that result and whether the operation log was emitted.           |

This command intentionally produces `warn`, `error`, and `fatal` severity examples. Use it only for the local showcase; the explicit environment gate prevents accidental normal or production traffic from doing so.

To exercise the same complete call path through Routa's disabled logger, restart with the no-op configuration and rerun the script:

```sh
ROUTA_DEMO_LOGGER=off ROUTA_DEMO_LOGGER_SHOWCASE=on pnpm dev
pnpm logger:exercise
```

Every request still succeeds, `operationLogEmitted` and all level checks are `false`, and Routa writes no route, request, or lifecycle logs. This demonstrates that handlers need no conditional logger guards. The project catalog's `projects.catalog_ready` line still appears at startup, because `src/services.ts` imports the shared logger directly and `logger: false` does not change it.

Normal PUT and HEAD contracts, plus framework-owned OPTIONS:

```sh
curl -s -X PUT -H 'Content-Type: application/json' \
  -d '{"name":"Replacement","active":true}' \
  http://127.0.0.1:3000/showcase/item-1
curl -s -I http://127.0.0.1:3000/showcase/item-1
curl -s -i -X OPTIONS http://127.0.0.1:3000/showcase/item-1
```

The automatic response is bodyless `204` with `Allow: GET, HEAD, OPTIONS, PUT`. Applications never declare an `options` contract, so the header cannot drift from the route.

A CORS preflight receives the same derived method list without Routa silently granting an origin; origin and request-header permission remain an explicit CORS policy decision:

```sh
curl -s -i -X OPTIONS \
  -H 'Origin: https://app.example.invalid' \
  -H 'Access-Control-Request-Method: PUT' \
  -H 'Access-Control-Request-Headers: content-type' \
  http://127.0.0.1:3000/showcase/item-1
```

Framework-generated client errors:

```sh
curl -s -i 'http://127.0.0.1:3000/showcase/item-1?verbose=maybe'    # 400 validation
curl -s -i -X PUT -H 'Content-Type: application/json' -d '{' \
  http://127.0.0.1:3000/showcase/item-1                            # 400 invalid JSON
curl -s -i -X PUT -H 'Content-Type: text/plain' -d 'name=test' \
  http://127.0.0.1:3000/showcase/item-1                            # 415
curl -s -i -H 'Accept: text/html' http://127.0.0.1:3000/showcase/item-1 # 406
curl -s -i -X POST http://127.0.0.1:3000/showcase/item-1           # 405 + Allow
```

Sign in and out with response cookies. Each cookie arrives as its own `Set-Cookie` field:

```sh
TOKEN=$(node scripts/mint-session.mjs acme:writer)
curl -s -i -X POST -H 'Content-Type: application/json' \
  -d "{\"token\":\"$TOKEN\"}" http://127.0.0.1:3000/auth/session   # 200 + session, signed_in
curl -s -i -X DELETE http://127.0.0.1:3000/auth/session           # bodyless 204 clearing both
curl -s -i -H 'Cookie: session=expired' \
  http://127.0.0.1:3000/tenants/acme/projects                     # 401 authenticationFailed
```

Routa's `401` responses set no cookies, so a stale `session` cookie is no longer cleared on `401`. Sign-in and sign-out run under automatic authentication too: a request that still carries an invalid session cookie gets `401` before the handler runs. Browser scripts cannot clear the `HttpOnly` session cookie, so a browser stays rejected until the cookie's one-hour `Max-Age` passes or the user clears the site's cookies; a non-browser client drops it from its cookie jar.

Authentication with every credential scheme. All of these credentials are demonstration values, unfit for production:

```sh
CERT=$(node -p 'encodeURIComponent(require("fs").readFileSync("scripts/demo-client-cert.pem", "utf8"))')
curl -s http://127.0.0.1:3000/whoami                                         # anonymous
curl -s -H "Cookie: session=$WRITER" http://127.0.0.1:3000/whoami             # session
curl -s -H 'Authorization: Bearer demo-token-admin' http://127.0.0.1:3000/whoami # accountToken
curl -s -H 'X-API-Key: demo-key-acme-sync' http://127.0.0.1:3000/whoami       # serviceKey
curl -s -H "X-Client-Cert: $CERT" http://127.0.0.1:3000/whoami                # clientCert (custom)
curl -s -i -H 'Authorization: Bearer wrong' http://127.0.0.1:3000/whoami      # 401, invalid_token
curl -s -i -H "Cookie: session=$WRITER" -H 'X-API-Key: demo-key-acme-sync' \
  http://127.0.0.1:3000/tenants/acme/projects                     # 400 ambiguousCredentials
curl -s -i -H 'Authorization: Bearer demo-token-acme-writer' \
  http://127.0.0.1:3000/tenants/acme/projects                     # 401: Bearer not accepted here
curl -s -H 'Authorization: Bearer demo-token-admin' http://127.0.0.1:3000/admin/reports
```

`pnpm auth:exercise` asserts the whole credential matrix through `createTestApp`, with no server.

Middleware scopes, permissions, helpers, and bodyless DELETE:

```sh
curl -s -i http://127.0.0.1:3000/tenants/acme/projects             # 401 authenticationRequired
curl -s -H "Cookie: session=$WRITER" \
  'http://127.0.0.1:3000/tenants/acme/projects?fields=id,%20name&sort=-name'
curl -s -i -X POST -H "Cookie: session=$SESSION" \
  -H 'Content-Type: application/json' -d '{"name":"Nope"}' \
  http://127.0.0.1:3000/tenants/acme/projects                     # typed 403
curl -s -X POST -H "Cookie: session=$WRITER" \
  -H 'Content-Type: application/json' -d '{"name":"Launch"}' \
  http://127.0.0.1:3000/tenants/acme/projects                     # 201
curl -s -i -X DELETE -H "Cookie: session=$WRITER" \
  http://127.0.0.1:3000/tenants/acme/projects/project_1           # bodyless 204
curl -s -H "Cookie: session=$SESSION" \
  'http://127.0.0.1:3000/admin/audit-events?limit=2'
```

Deprecation lifecycle headers:

```sh
curl -s -i http://127.0.0.1:3000/legacy
curl -s -i http://127.0.0.1:3000/legacy/old-project
```

The second response advertises `https://api.example.invalid/...` only as metadata. `.invalid` is reserved; the example never requires an external request.

## Safe scaffolding workflow

The runtime API is application-owned because its generated starting point was moved into middleware groups and gained business logic. It therefore has no scaffold manifest claiming ownership.

`scaffold/` is a separate TypeScript Routa project used only to demonstrate regeneration. Its manifest paths exactly match its generated route, schema, metadata, and baseline files.

```sh
cd examples/full-api
pnpm scaffold:preview    # read-only; every entry should be "= unchanged"
pnpm scaffold:update     # explicit --yes regeneration after reviewing the preview
```

`scaffold/openapi.yaml` demonstrates:

- path-level parameters and GET/PUT/HEAD generation (OPTIONS remains runtime-owned);
- UUID, email, URL, and date-time formats;
- nullable OpenAPI 3.1 type arrays;
- `additionalProperties` maps;
- `anyOf` unions and string `const` discriminants;
- boolean and number wire-value coercion for query parameters.

Routa deliberately rejects `allOf`, a `oneOf` without a discriminator, OpenAPI 3.0 `nullable`, and other unsupported schema forms with scaffold diagnostics; this healthy fixture uses only supported public forms.

Scaffold input also rejects explicit `OPTIONS` operations. The runtime derives OPTIONS from the generated application methods.

## Validation and OpenAPI workflow

```sh
cd examples/full-api
pnpm check
pnpm generate
pnpm build
pnpm lint
pnpm scaffold:preview
pnpm openapi:check
pnpm openapi:breaking
pnpm logger:exercise       # while the opt-in local showcase server is running
pnpm auth:exercise         # the authentication credential matrix, no server needed
pnpm pino:exercise         # the Pino lines the example's logger writes, no server needed
pnpm routes
pnpm routes:json
```

After an intentional runtime contract change, review it and update the committed baseline explicitly:

```sh
pnpm openapi:update
pnpm openapi:check
pnpm openapi:breaking
```

Routa generates the whole document from source, including components, metadata, and operation IDs. The baseline is only what `openapi:check` and `openapi:breaking` compare against.

## Deliberate scope

This example covers public APIs that belong in a healthy application. It does not force invalid-project diagnostic branches, low-level Hono adapter plumbing, compile-time-only utility types, or the interactive project-creation wizard into runtime routes. Those surfaces are exercised by CLI/core tests and the dedicated creation flow; representing them as successful API endpoints would be misleading.
