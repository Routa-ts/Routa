# create-routa-ts

## 0.7.0

### Minor Changes

- f80a74c: Start a generated application with `startServer(app)` from `@routa-ts/core/node`.
  Regenerate and commit `.routa/app.gen.ts`. Rename any middleware or low-level `createContext()` key named
  `signal` before upgrading. Routa now supplies a readonly `ctx.signal` for cooperative
  shutdown. Use `closed` to wait for actual completion after a shutdown deadline.

  On every host, Routa waits for downstream work started by `next()` before
  releasing services or responding to a middleware failure. Racing `next()`
  against a rejecting timer no longer returns an early error response.
  Apply timeouts to the operation that needs to stop.

  Keep the inferred return type of low-level context factories. Generic wrappers
  may need a concrete context type. Prefer `as const satisfies readonly HonoRoute[]` to preserve
  individual factory results.
  When calling a handler's `run` directly in tests, include
  `signal: new AbortController().signal` in the context you construct.

  Generic middleware factories passing a whole record to `next()` may now need
  to pass the declared fields explicitly, such as `next({ tenant: session.tenant })`.

- 361b539: New projects lint with type-aware Oxlint and format with Oxfmt instead of Biome. The starter writes `.oxlintrc.json` and `.oxfmtrc.json`, and `lint` now runs `oxlint && oxfmt --check`. Its `tsconfig.json` sets `rootDir` so TypeScript 7 accepts a starter created with `--no-openapi`. Existing projects are unchanged.
- ad2e6cd: Scaffold into a workspace as a workspace package. When the nearest directory above the new project with `pnpm-workspace.yaml` or a `package.json` with `workspaces` lists the project's folder in its package patterns, `create-routa-ts` leaves `.nvmrc`, `.vscode/`, and `.yarnrc.yml` to the workspace root, defaults to skipping `git init`, runs the install from the root, and prints the root's commands, such as `npm run dev -w services/api` or `pnpm --filter api dev`. A folder the patterns do not list gets a standalone project, as before.

  `ROUTA_PROJECT_REQUIRED` now suggests the create command of the package manager that ran Routa, such as `npm create routa-ts@latest`, and `pnpm create routa-ts@latest` when no package manager ran it, and, run from a workspace root, names the Routa projects it finds below it.

### Patch Changes

- 5cec966: `routa build` compiles with `tsconfig.build.json` when the project has one, and new projects get one that extends `tsconfig.json` and leaves out `*.test.ts` and `.routa/testing.gen.ts`. `*.test.ts` files and the test helper now stay out of `dist/` unless application code imports them, and `routa check` still type-checks tests through `tsconfig.json`. Existing projects keep compiling everything `tsconfig.json` includes until they add the file, shown in the installation guide.
- ad2e6cd: Print usage for `create-routa-ts --help` (and `-h`, and `routa create --help`) instead of creating `./routa-app` with defaults. An unknown option now fails with `Unknown option "<flag>".` before anything is written.
- ad2e6cd: Report Plug'n'Play installs instead of failing inside TypeScript. Routa runs TypeScript 7, which resolves packages only from `node_modules`, so a Plug'n'Play project failed `routa check`, `dev`, and `build` with errors such as `TS2688: Cannot find type definition file for 'node'`.

  - `routa check`, `routa dev`, and `routa build` find a `.pnp.cjs` file at or above the project, before any directory with its own `node_modules`, and stop with `ROUTA_PNP_UNSUPPORTED` before running TypeScript.
  - `create-routa-ts` writes `.yarnrc.yml` with `nodeLinker: node-modules` when Yarn 2 or later creates a standalone project, so Yarn installs into `node_modules`. Inside a workspace it leaves the linker to the workspace root.

  Migration:

  - In an existing Yarn 2+ project on Plug'n'Play, add `nodeLinker: node-modules` to `.yarnrc.yml` and reinstall. In a Yarn workspace, set it in the root `.yarnrc.yml`.

- 9ab59f2: Generate a request identity for every request, add opt-in correlation, and replace the automatic request events with safe ones.

  - Every request that reaches a Routa app gets a UUID that Routa generates and never takes from the request. Middleware, services factories, and handlers read it as readonly `ctx.requestId`, middleware and handlers log through the readonly request logger `ctx.logger`, every response carries it as `x-request-id`, and it holds for unmatched requests, validation failures, middleware rejects, authentication failures, `406`, automatic `OPTIONS`, `405`, and server errors. A response that a handler on the returned Hono app returns and the runtime cannot copy, such as a `101` upgrade response, goes back unchanged without identity headers, and `http.response.prepared` still records its status. A request that nothing on the returned Hono app answers, not even a middleware after `await next()`, fails as Hono's `500`, or the response of the app's `onError` handler, with identity headers and one event. Request identity holds with `logger: false`.
  - New `correlation` option in `createRouta` and `createHonoApp`: `true` reads `x-correlation-id`, `{ header: "x-trace-ref" }` another header, compared case-insensitively. Routa accepts one value of 1 to 128 ASCII letters, digits, `.`, `_`, or `-`, exposes it as `ctx.correlationId`, binds it to the request logger, and echoes it in the same response header. An absent, empty, repeated, or otherwise invalid value is ignored without rejecting the request. A header that is not a valid name, or that names `x-request-id`, a credential header (`authorization`, `proxy-authorization`, `cookie`, `set-cookie`), or a header Routa writes itself (`content-type`, `content-length`, `transfer-encoding`, `connection`, `allow`, `access-control-allow-methods`, `vary`, `deprecation`, `sunset`, `link`, `www-authenticate`), is rejected at startup and by `routa check`. New types `RequestIdentityContext` and `CorrelationConfig`.
  - `ctx.logger` is now a request logger: a child of the configured logger bound to `requestId`, and `correlationId` when accepted, which event data and later `child()` bindings cannot replace and `redact` paths do not redact. Without an accepted correlation ID its events carry no `correlationId`, even when the configured logger's bindings or the event data name one. The configured logger, and every module that imports it, stays without request identity. A request logger configured as another app's logger logs each request that app handles with that request's identity. Services factories receive the same request logger.
  - `http.request` is replaced by `http.response.prepared`, written once per prepared response with `requestId`, `correlationId` when present, `method` (a standard method or `_OTHER`), `route` (the route pattern or `[Unmatched]`), `status`, and `durationMs`. It says the response was prepared, not sent. `http.error` now carries `requestId`, `method`, `route`, `status`, and for invalid handler output `issueCount` and the distinct, sorted `issueCodes`, and no longer the request path, issue paths, or any error's message, name, stack, or authentication scheme. `services.cleanup_failed` now carries `failureCount` instead of a `failures` list of error messages, names, and stacks, and the request identity when a request's cleanup failed.
  - `requestId`, `correlationId`, and `logger` are reserved context keys like `services`: TypeScript and `routa check` (`ROUTA_CONTEXT_RESERVED`) reject middleware that provides one or passes one to `next()`, registration rejects one in `provides`, and a `next()` payload or assignment that bypasses the types fails the request that reaches it as a `500`. `x-request-id` and the configured correlation header are reserved response headers: TypeScript (for `x-request-id`), `routa check` (`ROUTA_RESPONSE_HEADER_RESERVED`), and registration reject an outcome or reject that declares one, and Routa sets `x-request-id` last on every response, echoes an accepted correlation ID over any other value, and removes the configured correlation header from a response when it accepted none, such as a value a handler forwarded from upstream. It leaves every other header alone.
  - `routa check` reads `correlation` from `src/routa.ts` without running it and reports `ROUTA_CORRELATION_CONFIG_UNRESOLVED`, `ROUTA_CORRELATION_HEADER_INVALID`, and `ROUTA_CORRELATION_HEADER_CONFLICT`. Through the type checker, it follows a default that `src/routa.ts` imports or re-exports, such as `export { default } from "./config.js"`, and a spread or config argument bound to an object literal or a `createRouta` call, here or in another module, and reads `correlation`, `services`, and `authentication` there like local members. A `createRouta` call is one to the function `@routa-ts/core` exports, imported under any name, called on a namespace import, or imported from a module that re-exports it; an application function of that name is read by its type. `ROUTA_CORRELATION_CONFIG_UNRESOLVED` also covers any other spread, config argument, computed key, or default export whose type may hold `correlation`, including a value typed `RoutaConfig`; a part whose type has no `correlation` member, such as `{ host: string; port: number }`, is ignored. `.routa/routes.gen.ts` exports `routaCorrelationHeader` when correlation is on, and startup refuses a `src/routa.ts` that disagrees with it.
  - Generated OpenAPI documents `x-request-id` on every operation response, and the correlation header as optional when correlation is on. `routa scaffold` and `create-routa-ts` write `x-request-id` into the baselines they create.

  Migration:

  - Replace `next(ctx)`, which passes the whole context on, with `next()`, or with `next({ ... })` holding only the values the middleware's `provides` declares. `ctx` now holds `requestId`, `correlationId`, and `logger`, which no middleware may pass on, so TypeScript and `routa check` report `next(ctx)` as TS2345, and at runtime the request fails as a `500`.
  - Remove middleware that provided `requestId`, `correlationId`, or `logger`, and read `ctx.requestId` instead. To keep a caller-supplied ID, turn on `correlation` and read `ctx.correlationId`; it never replaces the request identity.
  - Remove `x-request-id`, and the correlation header if you turn correlation on, from outcome and reject `headers`.
  - Update log queries and alerts from `http.request` to `http.response.prepared`, and from `path` to `route`. `http.error` and `services.cleanup_failed` no longer carry error text; send request errors to an error tracker with `onRequestError` instead.
  - Run `routa generate`, then `routa openapi breaking --update-baseline` once to accept the new response headers into `.routa/openapi-baseline.json`. `routa openapi breaking` reports no breaking change for them.
  - A client that reads every response header should expect `x-request-id`.

## 0.6.0

### Minor Changes

- db5d2ac: Make an outcome's `schema` optional, so a response can intentionally have no body.

  - An outcome with a `schema` requires `data` typed from it. An outcome without one forbids `data`, builds with `response.name()`, and sends an empty body at any status. An optional outcome `description` becomes the OpenAPI response description. Without it, Routa uses the humanized outcome name, so `notFound` becomes "Not found" instead of "Generated by Routa". Bodyless outcomes have no OpenAPI `content`, replacing the generic `{ "type": "object" }` fallback.
  - TypeScript rejects a `schema` on `204`, `205`, and `304` outcomes and on every `HEAD` outcome, informational `1xx` statuses, `304` outside `GET` and `HEAD`, and response schemas whose input and output differ or that use `.transform()`, `.default()`, `.catch()`, `z.coerce.*`, or codecs. `routa check` reports `ROUTA_RESPONSE_INFORMATIONAL_STATUS`, `ROUTA_RESPONSE_BODYLESS_SCHEMA`, and `ROUTA_RESPONSE_NOT_MODIFIED_METHOD`. Registering a hand-built contract that breaks the status and method rules throws at startup. A mutating response schema in a hand-built contract is caught by `routa check`, or at request time when response validation is on and the schema changes the returned value.
  - A handler result with a `type` that is not a declared outcome name no longer type-checks, even when its data matches another outcome. Build the result with `response.name(...)` or return a literal `type`.
  - Response validation never sends the parsed value. `routa dev` and `responseValidation: "always"` parse `data` and compare the result with the handler value; any change fails as invalid handler output, including unknown keys the schema would strip and the whitespace `z.url()` trims. `routa start` skips both by default and sends the handler value. Known outcome, data presence, and JSON serialization checks run in every mode.
  - `isBodylessStatus` keeps its meaning: `true` for the statuses HTTP forbids a body for (`204`, `205`, `304`). It no longer decides whether an outcome has a body.
  - Scaffolding writes a schema-less outcome for responses without content and for `204`, `205`, `304`, and `HEAD`, instead of a `z.unknown()` schema. JSON content that declares no schema still scaffolds a `z.unknown()` body.

  Migration: remove `schema` from `204`, `205`, `304`, and `HEAD` outcomes and return `{ type }` without `data`. Replace response transforms with wire-ready handler values. If a handler returned a `type` from a variable, return a declared name instead.

- f8283c8: Compose outcomes that share a status, and give middleware rejects the full outcome contract.

  - Generated OpenAPI no longer keeps the last schema written for a status. An operation's outcomes are its route `responses` plus the `rejects` of every middleware in its chain, and outcomes that share a status compose into one response. Body outcomes compose when each has a required property with a single string, number, or boolean literal value (`z.literal(...)` or a one-value `z.enum([...])`, read through component references and intersections) and the values all differ as text: the schema becomes a `oneOf` ordered by outcome name with that property as `discriminator.propertyName` (the alphabetically first one when several qualify), plus a `mapping` to referenced components whose names differ from their values. Headers declared by several of them project once, `required` only when every outcome requires them; cookies are listed once in `Set-Cookie`, which is `required` when every outcome requires some cookie, even different ones. The description lists each outcome's description in outcome-name order as a Markdown list. Nothing depends on source order, and Routa never falls back to `anyOf`.
  - `routa check` reports `ROUTA_RESPONSE_STATUS_AMBIGUOUS` for same-status body outcomes without such a discriminator, a body and a bodyless outcome under one status, and several bodyless outcomes under one status; `ROUTA_RESPONSE_HEADER_INCOMPATIBLE` for one header name with different schemas under one status (compared by content, so a component reference and an equal inline schema agree); `ROUTA_RESPONSE_COOKIE_CONFLICT` for one cookie identity from different `createCookie` declarations under one status; and `ROUTA_OUTCOME_NAME_COLLISION` for a route outcome and a reject, or two rejects, that share a name.
  - Middleware `rejects` now go through the same `routa check` and OpenAPI reader as route outcomes. Reject `headers` and `cookies` are checked and documented, a reject that `routa check` cannot read (a spread, a computed name, status, or description, an unreadable schema, or a `createMiddleware` config spread that could hide its `rejects`) reports `ROUTA_SCHEMA_UNSUPPORTED` instead of disappearing, a lifecycle-owned reject header reports `ROUTA_RESPONSE_HEADER_LIFECYCLE`, and a reject with a `schema` reachable from a `HEAD` route reports `ROUTA_RESPONSE_BODYLESS_SCHEMA` and fails registration.
  - A handler can return only its route's outcomes and a middleware only its own rejects; anything else is invalid handler output. Runtime cookie conflict messages name the producer, such as `middleware[0] reject "expired"`, and `routa check` messages name the middleware behind a reject.
  - `next()` now resolves to an opaque `MiddlewareContinuation`, the outcome the rest of the chain selected. A continuing middleware must return it unchanged: TypeScript rejects a copy or added headers and cookies with `Return the value next() resolved to, unchanged.`, and returning anything else after `next()`, including one of the middleware's own rejects, fails as invalid handler output. Routa validates and serializes the selected outcome before `next()` resolves, so later changes to the objects it was built from do not reach the response.
  - TypeScript flags a route outcome named like a reject of the route's own `middleware`, and registration fails for any route outcome and reject, or two rejects, that share a name. The registration message changed from `Duplicate middleware reject key "…"` to `Outcome "…" on … is declared by … and by …`.
  - `MiddlewareNext` and `MiddlewareRunArgs` lost their unused `TRejects` type parameter.

  Computed property keys in outcome declarations now fail with `ROUTA_SCHEMA_UNSUPPORTED` instead of silently omitting contract fields from generated metadata. Use static property names for route outcomes and middleware rejects.

  Migration: give same-status outcomes a literal discriminator (for example `kind: z.literal("created")`) or distinct statuses. Remove route outcomes that redeclare a middleware reject, such as a route `unauthorized` outcome next to an auth middleware's `unauthorized` reject; the reject is already part of the operation. A middleware that read or changed the result of `await next()` must return that result unchanged; move response decisions into the handler or a reject that returns before `next()`. Drop the `TRejects` argument from explicit `MiddlewareNext<…>` and `MiddlewareRunArgs<…>` references.

- 364608f: Let a named outcome set and clear cookies through typed handles.

  - `createCookie` is a new `@routa-ts/core` export. It declares a cookie once with a `name`, a value `schema` (a string, number, or boolean that does not change values), and static attributes: `httpOnly`, `secure`, `sameSite`, and `path` are required; `domain`, `maxAge`, `expires` (an ISO 8601 date-time string), and `partitioned` are optional. The handle's `set(value)` and `clear()` are pure and return typed effects.
  - An outcome lists the handles it may emit in `cookies`. The result's `cookies` is an array of effects for those handles only: it is optional, it is forbidden when the outcome declares none, and an effect for another handle fails TypeScript. A bare handle is optional; write `{ handle: session, required: true }` to require a `set` or `clear` effect for it, which TypeScript checks and Routa enforces in every validation mode. An outcome with a required cookie has no builder. Builders do not take cookies, so return `{ type, data, cookies: [session.set(token)] }`.
  - Routa validates, percent-encodes, and sends each effect as its own `Set-Cookie` field, never joined with commas, through the same finalization step as headers. Terminal middleware `rejects` accept `cookies` and share that path. `clear()` keeps the name, domain, path, and security attributes and adds `Max-Age=0` and an epoch `Expires`.
  - `SameSite=None` and `Partitioned` require `secure: true`; a `__Secure-` name requires `secure: true`; a `__Host-` name requires `secure: true`, `path: "/"`, and no `domain`. A path starts with `/`, uses printable ASCII without `;`, and has no trailing space; write non-ASCII paths percent-encoded. TypeScript catches these where the literal types allow it, and `createCookie` and `routa check` always do.
  - Cookie identity is name, domain, and path. One producer owns an identity in a response, so the same handle twice, or two handles with one identity, fails. The same name with a different domain or path is allowed and warns in `routa check` and at startup. A raw `Set-Cookie` header stays reserved.
  - Cookie value parsing and the comparison with your value follow `responseValidation` like the body and headers. Declared handles, required effects, one effect per identity, and safe encoding are checked in every mode.
  - `routa check` reads each `createCookie` declaration through relative imports, `export { name }`, aliases, and `export *` re-exports, and reports `ROUTA_RESPONSE_COOKIE_UNRESOLVED`, `_STATIC`, `_ATTRIBUTE`, `_NAME`, `_RULE`, `_VALUE`, `_CONFLICT`, and the `_SCOPE` warning. It accepts a `cookies` field in returned results.
  - Generated OpenAPI documents an outcome's cookies through one standard `Set-Cookie` Header Object that lists names and static attributes and says each cookie is a separate repeated field. The header is required, and its description names the cookies, when the outcome declares a required cookie. `openapi check` compares that description, so a changed cookie attribute is drift. It never includes values or examples, and adds no vendor extension.
  - Relative imports that name a directory now resolve to its `index.ts` instead of failing.
  - A `middleware.ts` file can export middleware declared later with `export { name }`, under an alias, or through `export *`. Generated route metadata now records each middleware by the `middleware.ts` file and the name it exports, so aliased middleware loads at startup. Explicit middleware exports take precedence over wildcard exports with the same name, and overlapping wildcard paths include an exported name once.

  Migration: none for existing outcomes. To send a cookie, declare it with `createCookie`, list it in the outcome's `cookies`, and return its effect from the handler instead of writing a `Set-Cookie` header.

- e23a545: Generate a project-bound `createTestApp` that builds isolated, in-memory test applications with replaced services.

  - `routa check`, `routa generate`, `routa build`, and `routa dev` now also write `.routa/testing.gen.ts` for every project, and `routa generate` reports both files. It exports `createTestApp`, which needs no app argument and opens no listener. `const app = await createTestApp()` runs the production factories; `app.request("/orders", init)` sends a request through the real routes, middleware, validation, services, and serialization; `await app.dispose()` releases the instance. Import it as `.routa/testing.gen.js` from tests; `routa build` compiles it with the rest of `.routa/`. Commit it with the other generated files. Run `routa generate` after `routa scaffold`, which does not write it.
  - Replace whole scopes before construction with `createTestApp(testAppServices)` or `createTestApp({ services, routes: { "/orders": { services, methods: { post: { services } } } } })`. A replaced scope's original factory never runs. Omitted scopes keep their factories and receive replaced services through `ctx`. A replacement returns its scope's complete contract, and Routa checks its names at runtime as in production. TypeScript rejects an unknown path, an undeclared method, a scope without services, and an incomplete or mistyped factory. When a call slips past the types, `createTestApp` rejects an unknown path, method, or scope, or a value that is not a factory, before any factory runs. A replacement's returned names are checked when it runs, as in production, and its service members are never checked at runtime.
  - The file exports `ServicesFactory<Scope>`, each scope's factory type, keyed by `"application"`, a route path such as `"/orders"`, or a method and path such as `"POST /orders"`. Annotate a factory declared on its own, in a test or in application code, with it instead of repeating the contract or its context. It also exports `TestAppOptions`.
  - Each test application has its own factory calls and cleanup, on the production schedule: a failed application factory releases its registered cleanup and `createTestApp` rejects with its error; a failed route-file or method factory makes the matching `request` resolve with a `500` response after request cleanup; `request` settles after request cleanup; `dispose()` rejects new requests, drains accepted ones, then releases application services, shares one outcome across repeated and concurrent calls, and rejects with an `AggregateError` when cleanup failed. It sets no deadline, so hung work keeps it pending. Importing the file runs no application module or factory.
  - `@routa-ts/core/testing` exports `createTestApplication`, `ProjectModules`, and `TestApplication`, which the generated file uses. `@routa-ts/core/hono` exports `createProjectApplication`, which builds a project's application from a module loader; `routa dev`, `routa start`, and test applications all build through it. `ServiceReplacements`, `ProjectModuleLoader`, `CreateProjectApplicationOptions`, and `ProjectApplication` are exported with it.
  - `create-routa-ts` writes `.routa/testing.gen.ts` with the other generated files.

- 4a1c2ed: Project Zod schemas to OpenAPI from source and check them in `routa check`.

  - `.describe()` and literal `.meta()` keys (`title`, `description`, `deprecated`, `example`, `examples`, `readOnly`, `writeOnly`, `externalDocs`, and `x-` extensions) now appear on the generated Schema Object at root, nested, inline, and component locations.
  - `components.schemas` now comes from source instead of the baseline. `.meta({ id })` names a component, an exported schema a route uses is a component named after its export, and an alias reuses its target's component. Two declarations that claim the same explicit `id` fail with `ROUTA_SCHEMA_COMPONENT_COLLISION`, even when their content is equal. Declarations named by the same export share one component when their projections are equal and fail when they differ.
  - `z.discriminatedUnion` generates `oneOf` with `discriminator.propertyName`, and `z.intersection` and `.and()` generate `allOf`, folding plain object members into one object unless a member, such as a record, constrains additional properties. As in Zod, the result rejects unknown keys only when every member is strict, and intersected parameter containers split into parameters even when their members are exported or described. `z.record()` key schemas generate `propertyNames`, and enum keys are required. Scaffolding maps `anyOf` to `z.union` and a discriminated `oneOf` to `z.discriminatedUnion`, so re-scaffolding an `anyOf` that has a `discriminator` now writes `z.union`.
  - Input schemas document the incoming side: `.default()` and `.catch()` make a property optional, and `.transform()` or `.pipe()` after a readable schema documents that schema. `z.stringbool()` is a `boolean` parameter and a `string` JSON body property. `z.preprocess()` and a leading `z.transform()` print a `ROUTA_SCHEMA_OPAQUE_INPUT` warning.
  - `routa check` now fails on schemas it cannot read (`ROUTA_SCHEMA_UNSUPPORTED`, `ROUTA_SCHEMA_UNRESOLVED`), metadata misuse (`ROUTA_SCHEMA_META_*`, `ROUTA_SCHEMA_REGISTRY`), and response schemas that change values (`ROUTA_RESPONSE_SCHEMA_MUTATION`), including record keys, `.check()` arguments declared in the same file, and `z.url({ normalize: true })`. `z.date()`, which has no JSON form, route `input` built from spreads or shared variables, response outcomes built from spreads, and `.check()` arguments or URL options Routa cannot classify now report `ROUTA_SCHEMA_UNSUPPORTED`. These replace the `ROUTA_OPENAPI_UNSUPPORTED_ZOD` warning, and generation no longer emits empty schemas for them.
  - Route inputs, outcomes, headers, and middleware rejects can use a schema imported by name from a relative module, through aliases and `export { ... } from` or `export * from` re-exports. Routa reads the declaration in its own file and names its component after the declared export. Package imports and tsconfig path aliases report `ROUTA_SCHEMA_UNRESOLVED`.
  - Middleware reject schemas resolve identifiers from the file that declares the middleware, following barrels and aliased re-exports such as `export { guard as adminGuard } from "./guard.js"`. Middleware imported through an aliased re-export no longer reports `ROUTA_MIDDLEWARE_UNRESOLVED`.
  - `routa openapi check` compares schemas by content, so inline and `$ref` spellings of the same schema are not drift.
  - New projects declare `zod@^4.6.7`, matching the `@routa-ts/core` peer.

  Migration: run `routa check` and fix each reported schema. Replace response transforms, defaults, and coercions with wire-ready handler values, and `z.date()` with `z.iso.datetime()`. If a route imports a schema from a package or through a tsconfig path alias (`ROUTA_SCHEMA_UNRESOLVED`), declare it in a project module and import it through a relative path. Then run `routa openapi check`; if it reports drift from corrected projections, such as query helpers now documented as strings or baseline-only component details, review the change and accept it with `routa openapi breaking --update-baseline`.

- 0a4e02f: Let a named outcome declare its response headers.

  - An outcome's `headers` is a Zod object keyed by lowercase header names with string, number, or boolean values (or literals and enums of them). The handler result's `headers` is required when any declared header is required, optional when all are, and forbidden when the outcome declares none. `response.name(data, headers)` and, for a bodyless outcome, `response.name(headers)` build the result. Outcomes without `headers` keep their current source.
  - Routa serializes each value to one header string, and bodyless outcomes can send their declared headers without receiving content headers. Declared names, required headers, and safe values (no line breaks, no surrounding whitespace, finite numbers) are checked in every mode. Zod parsing and the comparison with your value follow `responseValidation` like the body, so a header schema must not change values either.
  - A header has one owner. Routa owns `content-type`, `content-length`, `transfer-encoding`, `connection`, and `set-cookie`, and with `lifecycleHeaders` on it owns `deprecation`, `sunset`, and the successor `link`. A declaration that claims one, declares a name that is not lowercase, declares two names that differ only in case, or declares a value that is not a string, number, or boolean fails. TypeScript catches the rules it can know from the declaration alone: reserved names, names that are not lowercase, and values that are not scalars. `routa check` (`ROUTA_RESPONSE_HEADER_NAME`, `_COLLISION`, `_RESERVED`, `_LIFECYCLE`, `_VALUE`) and app registration also catch conflicts with lifecycle headers, which depend on the application's `lifecycleHeaders` setting and the route's `deprecation`, so TypeScript cannot see them. `routa check` treats any `lifecycleHeaders` value other than an omitted key or a literal `false` as possibly on, and a `createRouta` config it cannot read (a variable, a call, a spread, or a computed key) the same way. A default config with no local `createRouta` call, including a re-export, also counts as possibly on. A result that writes an undeclared header, the same header in two cases, or a header a lifecycle header also writes fails as invalid handler output instead of merging or overwriting.
  - Declared headers become Header Objects in the generated OpenAPI response, with the header's schema, `required`, and description. All response headers, declared and lifecycle, now leave through one finalization step.
  - `routa check` accepts a `headers` field in returned results next to `type` and `data`.

  Migration: none for existing outcomes. If an outcome already declared nothing, nothing changes. To send a header such as `etag` or `retry-after`, declare it in the outcome's `headers` and return it from the handler instead of setting it elsewhere.

## 0.5.0

No changes in this release.

## 0.4.1

No changes in this release.

## 0.4.0

No changes in this release.

## 0.3.1

## 0.3.0

### Minor Changes

- e0914d8: Add configurable runtime response validation, validate responses by default in development, preserve opt-in production validation, project middleware context through declared schemas, log safe structured schema issue paths, and reject thrown raw `Response` bypasses.

## 0.2.0

### Minor Changes

- 1c92b3d: Remove the legacy `defineRoute` API and require path-bound `createRouteRoot` route configs across project creation, OpenAPI scaffolding, dev stubs, examples, and validation.

## 0.1.2

### Patch Changes

- Release package updates after the docs launch.

## 0.1.1

### Patch Changes

- 05ea5b0: Add npm package READMEs and metadata, and prepare releases for npm trusted publishing.

## 0.1.0

### Minor Changes

- 7cb796f: Harden packaging and scaffold for release readiness, close contract gaps between types/scaffold/runtime, and widen schema round-trip coverage with deeper test fixtures.

## 0.0.1

### Patch Changes

- Add initial packaging and release workflow with bundled CLI/create artifacts, Changesets versioning, pack smoke tests, and improved CLI create UX.
