# @routa-ts/core

## 0.7.0

### Minor Changes

- 9319b62: Add `createAuthorizationMiddleware<Requirements>()` so a policy and its denial result can call application services listed in `requiresServices`. `routa check` verifies each guard's services are available where it runs, as it does for `createMiddleware<Requirements>()`.
- c5e97ae: Reject a correlation header that a configured credential scheme reads.

  - `correlation` can no longer name the header an `apiKey()` scheme's `header` or a `custom()` scheme's `transport.header` declares, in any casing. `routa check` reports `ROUTA_CORRELATION_HEADER_CONFLICT` with the scheme's kind and name, such as `The correlation header "X-API-Key" in src/routa.ts names x-api-key, which the apiKey scheme "serviceKey" reads its credential from.`. It compares the scheme declarations it reads from source and never runs an authenticator or extractor; a scheme header it cannot read is reported as `ROUTA_AUTH_CONFIG_UNRESOLVED`, as before. Startup, `createApplication`, and `createHonoApp` throw a `TypeError` naming the scheme before they serve a request. `createApplication` compares the header with the schemes before the services factory runs, so a conflict constructs no services. `bearer()` and the cookie schemes read `authorization` and `cookie`, which were already rejected.
  - `routa scaffold` reads the same scheme declarations and stops with `ROUTA_CORRELATION_HEADER_CONFLICT` before it writes any file.
  - Routa does not support mounting one Routa app in another with Hono's `route()`. A mounted Routa app answers every request that reaches it, whether a Routa route, a Hono handler added to it, or nothing would answer it, with Routa's internal `500` problem, and runs no authenticator. The response keeps the outer app's `x-request-id`, and neither app echoes nor logs a correlation ID. The mounted app logs `http.error` and reports to its `onRequestError` with the new code `configuration_error` and the new stage `identity`. The error says the app is mounted in another Routa app, which Routa does not support, and what to do instead, and holds no header value. A Routa app mounted in a plain Hono app, a plain Hono app mounted in a Routa app, and an app reached through `fetch` or Hono's `mount()` work as before.

  Migration:

  - If `correlation` names a header one of your credential schemes reads, choose another header for correlation, such as `x-correlation-id`, and update the callers that send it.
  - If you mount one Routa app in another with `route()`, move the mounted app's route files into the outer app's `src/routes/` folders, using a folder for its path prefix and folder middleware for its own middleware, or run the two apps as separate servers.

- d28c44b: Add `denial` to `createAuthorizationMiddleware` for a custom rejection, returned as a fixed result or from a function called only after the policy denies. Add `authorizationDeniedHead`, a bodyless no-store 403 for guards that explicit `HEAD` operations reach. `routa check` reads denials without running them, projects them into OpenAPI, and names the bodyless denial when an explicit `HEAD` reaches a bodyful guard.
- ad2e6cd: Print unexpected request errors in `routa dev` when `src/routa.ts` sets no `onRequestError`. Routa's `http.error` event leaves the error's name, message, and stack out, so a handler throw in development showed only `unexpected_failure` and `handler`. `routa dev` now prints the failed request and the thrown value, stack included, to the terminal. `routa start` and `createTestApp` are unchanged, and setting `onRequestError` replaces the output. `createProjectApplication` takes the new `defaultOnRequestError` option, which `routa dev` uses.

  The `TypeError` for an `onRequestError` that is not a function now ends `Omit it to use Routa's default, which prints each failure in routa dev and reports nothing elsewhere.` instead of `Omit it to report nothing.`

- addd871: Share typed application configuration with service factories and accept complete environment replacements in generated test apps. Export a named loader when using application services.
- 056f7c7: Require a number literal `status` in route outcomes and middleware rejects at the type level. An outcome object kept in a variable without `as const` has its status widened to `number`, which loses the exact status for `response` helpers and results. `createRoute` and `createMiddleware` now report it: `The status must be a number literal such as 404. Declare a shared outcome with as const, or as const satisfies RouteOutcome; a RouteOutcome type annotation widens the status to number.`

  Migration:

  - If you pass `createRoute` or `createMiddleware` an outcome or `responses` object held in a variable, add `as const` to it. Outcomes written inline are unaffected, and `routa check` already required literal statuses in route files.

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

- bae0e43: Add `onRequestError`, and record a stable failure code and stage on `http.error`.

  - New `onRequestError` option in `createRouta`, `createHonoApp`, and `createApplication`. Routa calls it once for each request that fails unexpectedly or breaks its response contract, with the value that was thrown, unchanged, and a frozen diagnostic: `code`, `stage`, `requestId`, `correlationId` when accepted, `method`, `route`, and `status`. An authenticator, extractor, principal schema, services factory, response body serialization (a bigint, a circular reference, or a throwing `toJSON()` or getter), or response or context schema refinement that throws passes its own error, not the error Routa answers with, and the response and what middleware catches from `next()` stay as before. Classification follows the existing error mapping: any `ZodError` that escapes a handler or `createContext`, and a request body that cannot be read or parsed, including a body stream that errors when the client aborts, answer `400` and are not reported. Input validation failures, `415`, `406`, authentication rejections, declared outcomes and middleware rejects of any status, `404`, `405`, and automatic `OPTIONS` are not reported. Startup and cleanup failures keep their owners, and errors from handlers added to the Hono app stay with `app.onError()`.
  - Routa chooses the response before it calls `onRequestError` synchronously, and does not await a promise it returns, so only the callback's synchronous work runs before the response returns. A callback that throws or rejects never changes the response; Routa writes one fixed `routa.on_request_error.failed` line to `console.error` per application, without either error's text. A returned promise's rejection is handled as a logger sink's is, so it never causes an unhandled rejection, except from a promise subclass whose `constructor`, `Symbol.species`, or species constructor throws. The callback runs with `logger: false` and at any logger level. Startup throws a `TypeError` when the option is not a function. `routa check` and `routa generate` never read it, and generated OpenAPI does not change.
  - `http.error` now carries `code` (`unexpected_failure` or `contract_violation`) and `stage` (`authentication`, `context`, `input`, `services`, `middleware`, `handler`, or `response`). A failure keeps the stage where it was first thrown, so a handler error that middleware rethrows stays `handler`.
  - New types `RequestErrorReporter`, `RequestErrorDiagnostic`, `RequestErrorCode`, and `RequestErrorStage`.

  Migration:

  - Log queries that match `http.error` data exactly should expect the new `code` and `stage` fields.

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

- 87a5fa8: Add `createAuthorizationMiddleware` and the ordinary middleware prerequisite `requiresPrincipal: true`. Place either after `requireAuth()`. Policies return a boolean and the default denial is a no-store 403. Multiple middleware can reuse the same named rejection declaration. Independent declarations still need distinct names. Existing OpenAPI permissions remain documentation only.

  `ctx.auth.principal` is now a per-request copy when the principal is a plain object, with read-only `id` and `type`: a direct assignment is a type error and throws a `TypeError`. Routa never writes to the object your authenticator or schema returned. A class instance or an object with getters is passed through unchanged, and Routa compares its `id` and `type` before each policy. In folder middleware files, `routa check` now refuses principal guards exported through `let`, `var` or `export default`, or reached through bindings it cannot follow, instead of leaving them out of the chain. A guard contract must declare its fields as plain properties, without computed keys, accessors or spreads. Route middleware given as a `const` array, local or imported, as `{ middleware }` shorthand, or by spreading a const object into the route is now read with the runtime's precedence; a member Routa cannot read that could replace a known list fails `routa check`. If application code changes a route's list so that middleware in the generated metadata no longer runs, the application refuses to start. For all middleware, `requires: [...] as const` is now read instead of being treated as empty, so `routa check` can report ordering or missing-context errors it missed before, a reject object shared by several middleware is one outcome instead of a name collision, and generated rejects record the `source` of shared declarations, so regenerating may change `routes.gen.ts`.

  Migration:

  - When you add `requiresPrincipal: true`, a `ZodError` from the policy itself produces a private `500` instead of a validation `400`. Declare request validation in `input` to keep returning `400` for invalid input.
  - If middleware or a handler assigns to `ctx.auth.principal.id` or `.type`, normalize the value in the principal schema instead, such as `id: z.string().trim()`, or keep the derived value in your own context key.
  - If your principal schema returns your own plain object, such as through `z.any()`, `ctx.auth.principal` is a copy of it. Code that looks the principal up by object identity, or a proxy that computes claims, should use a class instance or put those claims in the schema's output. A copy of a plain object preserves property descriptors but loses proxy write traps. If a proxy blocks changes to a claim, make the property non-writable on the schema output or freeze that output before returning it. Freeze nested values separately if they also need protection.
  - If a folder `middleware.ts` exports a principal guard with `let`, `var` or `export default`, export it by name with `const`.
  - If `routa check` now reports `ROUTA_MIDDLEWARE_ORDER` for middleware with `requires: [...] as const`, provide that context key before the middleware on every route that uses it.
  - If `routa check` reports a computed middleware field, write the field directly, for example `rejects` instead of `[key]` for `const key = "rejects"`. Computed contract fields could previously disappear from generated metadata and OpenAPI.

- fd5266a: Make `createLogger` sanitize every event before its sink, and accept only `createLogger` loggers in Routa configuration.

  - Level methods, `log(event)`, and child bindings go through one pipeline. Keys matching the baseline sensitive names (`authorization`, `cookie`, `set-cookie`, `password`, `passwordHash`, `passphrase`, `secret`, `token`, `jwt`, `credentials`, API-key variants, and the other names the core reference lists) become `[Redacted]` at any depth, compared case-insensitively with `-` and `_` removed, never as substrings, so `tokenCount` is kept. The new `redact` option adds dot-separated field paths from the event data root, with `*` for any key or array index, such as `"orders.*.card"`. Both are decided on the whole key, before escaping or truncation, and a key longer than 4,096 characters always has its value redacted. No option turns the baseline off.
  - Data is copied as JSON values without running getters or `toJSON`. Plain objects, arrays, dates, and primitives are kept; class instances, `Error`, `Map`, `Set`, functions, symbols, and accessor properties become `[Unsupported]`, and cycles become `[Circular]`. Nesting beyond 10 levels, more than 100 keys or items per container, more than 1,000 values per event, `[Redacted]` and other markers included, and strings past 4,096 characters become `[Truncated]`; a `bigint` becomes its decimal string, or `[Truncated]` when that string would be longer than 4,096 characters. An event's bindings and data count as one object, bindings first. Control, line-separator, and bidirectional characters in event names, messages, timestamps, keys, and values are escaped, so one event is one line. Your objects are never changed, and a child snapshots its bindings when you call `child`.
  - Logging never throws and never waits for the sink. An event that cannot be sanitized is discarded, and a sink that throws or rejects loses only that event; neither changes a request's result or causes an unhandled rejection, except from a returned promise subclass whose `constructor`, `Symbol.species`, or species constructor throws. Each `createLogger()` call, its children included, reports each kind of failure once on `console.error` as `routa.logger.event_discarded` or `routa.logger.sink_failed`, without the event or error.
  - The default sink writes one JSON line per event, `{"timestamp","level","event","message","data"}`, instead of a text line. A `src/routa.ts` without `logger` still logs at `info`.
  - `createLogger` throws a `TypeError` for an unknown option or an invalid `level`, `enabled`, `sink`, `now`, or `redact`.
  - `RoutaLogger` is created only by `createLogger`. TypeScript rejects a hand-written object of the same shape, and loading a `src/routa.ts`, `createApplication`, and `createHonoApp` reject one at runtime with a `TypeError` that names the migration. Loggers are frozen, and the `RoutaLogger` type marks their members `readonly`. A logger created by another copy of `@routa-ts/core` is accepted.
  - New type `RoutaLogSink` for sinks. `logger: false` still gives handlers a no-op `ctx.logger` and changes no shared logger instance.

  Migration: replace a custom `RoutaLogger` implementation or adapter with `createLogger({ sink })`, and forward events from the sink, for example `sink: ({ level, event, message, data }) => pino[level]({ event, data }, message)`. Keep `data` under its own key: spread into Pino's first argument, a `level`, `time`, or `msg` field would replace Pino's own. Your application keeps owning the backend's buffering, flushing, and shutdown. Leave credentials out of logs: log a presence flag such as `tokenPresent` instead. Rename a field that now matches a baseline sensitive name only when its value is safe to log. Log explicit fields such as `error.name` instead of `Error` or class instances. Update log collectors that parsed the old text console format.

- ec8ba5d: Drain requests and release services on SIGTERM or SIGINT in `routa start`. Rebuild with
  `routa build` to include the generated application definition. Update process supervisors
  that expected 143 or 130 to accept 0 after clean shutdown and 1 on startup, listener or
  cleanup failure or deadline expiry. Allow more time than `lifecycle.shutdownTimeoutMs` (30
  seconds by default) before forcing termination.

  Remove application signal handlers that call `process.exit()` under `routa start`. Move
  resource release to `onCleanup` so shutdown can finish draining.

  Production now emits `api.failed` instead of `api.start_failed`. `api.started` omits the
  host and logs the bound port, so `port: 0` shows the port the system assigned. On failure,
  production writes a safe terminal diagnostic even with logging disabled. Custom executables
  can await `server.shutdownReport` to observe automatic shutdown without initiating it. Only
  `closed` proves completion.

  Production no longer prints the error behind a startup failure, because its message may hold
  credentials. This covers configuration and module imports, project mismatches, service
  factories, route registration and the listener. A failed application cleanup in production
  now logs `api.failed` with `code: "cleanupFailed"` and `phase: "applicationCleanup"` instead
  of `services.cleanup_failed`. It logs one event per failed callback instead of one event
  with `failureCount`. Request cleanup failures still log `services.cleanup_failed` once their
  callbacks settle, so keep request cleanup alerts on that event. During shutdown each failed
  request callback also logs `api.failed` with phase `requestCleanup`. For an application
  cleanup alert, count `api.failed` events with code `cleanupFailed` and phase
  `applicationCleanup`. The shutdown report's `failureCounts` and the terminal diagnostic's
  `failureCount` count lifecycle failures only, which include request cleanup failures during
  shutdown but not earlier ones. `api.failed` has a code and phase, and sometimes a file or
  reason, instead of `error`, `host` and `port`. JSON diagnostics replace the plain-text `Port
  … is already in use`, `ROUTA_ENV_LOAD_FAILED` and `ROUTA_ENV_INVALID_RESULT` lines, without
  the address or the loader's message. `routa dev` still prints errors from configuration,
  modules, factories and registration. The Run and Start guide shows how to reproduce these
  errors in the failing environment.

  Production now imports configuration before route modules. Development still loads
  routes first. Import environment setup directly where module-level values need it.

  Production summarizes source validation errors and no longer prints the TypeScript parser's
  own output. Run `routa check` for full diagnostics. A failed launch of the validator or
  runtime reports `runtimeLaunchFailed` instead of the raw spawn error. A missing or stale build
  names the file when its path is safe to show, and otherwise "a project module".

- 619e979: Load application configuration once before startup and infer readonly `ctx.env` in middleware and handlers. Rename middleware-provided `env` keys before upgrading. Regenerate project types after configuring a loader.

### Patch Changes

- 9392ae6: Say what to use instead when middleware or `createContext` claims a reserved context key.

  - Registration errors for middleware that provides `ctx.services`, `ctx.requestId`, `ctx.correlationId`, or `ctx.logger`, or `ctx.auth` when authentication is configured, now give the reason and advice `routa check` gives for `ROUTA_CONTEXT_RESERVED`. They said `Rename the provided key.` before. For `ctx.auth`, which only registration checks, the advice is `Rename the context key. Routa resolves ctx.auth from the request's credential.`
  - Request errors for middleware that passes one of the first four keys to `next()`, or a `createContext` that returns `ctx.services`, give the same reason and advice. They said `Rename the context key.` before. For `ctx.services` the advice is `Rename the context key. To share an application dependency, declare it as an application service.`

- 2dc696a: Distinguish environment loader failures from invalid return values in `routa dev` and `routa start` without exposing provider errors. Explain how to narrow configuration spreads that can hide environment or correlation settings.
- 4b470f9: Read authentication once, before the services factory runs.

  - `createApplication`, `createProjectApplication`, and `routa start` now read and check `authentication`, with the logger, `correlation`, and `onRequestError`, once before the application services factory runs. An invalid authentication configuration, or a correlation header a credential scheme reads, now rejects without constructing any service.
  - The schemes Routa checks against `.routa/routes.gen.ts` at startup are the schemes requests authenticate with. Before, startup read `authentication` again after the services factory, so a scheme a getter added once the factory ran could authenticate requests although the generated metadata, types, and OpenAPI did not declare it. Such a scheme is now ignored.

  Migration:

  - If your `authentication` config depends on state the services factory sets, compute that state in `src/routa.ts` instead. Authenticators still run per request and may read anything at that point.

- ad2e6cd: Type `Sort()`'s parsed `direction` as `"asc" | "desc"` instead of `string`, as the reference documents, so the parsed query passes to functions typed with that union.
- ad2e6cd: Match static path segments before dynamic ones regardless of file order. A root route such as `src/routes/$slug/` (`/:slug`) no longer answers `GET /status` or `GET /links` when those routes exist. Paths are compared segment by segment, and the first segment where one path is static and the other is a parameter decides which route answers.

  A request for a static path with an undeclared method now gets that path's `405` instead of reaching a dynamic route: with only `POST /links` declared beside `/:slug`, `GET /links` answers `405` with `Allow: OPTIONS, POST`.

## 0.6.0

### Minor Changes

- 04e6aa5: Add typed application services, and reserve `ctx.services` for them.

  - `defineServices<AppServices>()` fixes a service contract and returns a helper: `const defineAppServices = defineServices<AppServices>();`, then `createRouta({ services: defineAppServices(factory) })`. The inline `defineServices<AppServices>()(factory)` is equivalent. Factories may be sync or async and receive `{ logger, onCleanup }`. TypeScript rejects a factory that misses a service or returns an incompatible one, and a contract with optional services or an index signature.
  - `routa check` and `routa generate` read the contract from source without importing application modules or running the factory. `services` may sit in the `createRouta` object, or in a `const` object literal, local or imported, that is passed to `createRouta` or spread into it, and a contract may merge interface declarations within one module. `.routa/routes.gen.ts` gains `routaApplicationServices`, the sorted service names, and `RoutaApplicationServices`, a type-only reference to the contract that types `ctx.services` in handlers. Handlers see the contract, never the factory's implementations. Projects without services get byte-identical generated files and no `ctx.services`. Service contracts never reach OpenAPI. New diagnostics: `ROUTA_SERVICES_UNRESOLVED`, `ROUTA_SERVICES_CONTRACT_UNRESOLVED`, and `ROUTA_SERVICES_CONTRACT_UNSUPPORTED`, plus the warning `ROUTA_SERVICES_SPREAD_UNRESOLVED` when a spread, computed key, or config argument Routa cannot read may hide `services`.
  - `routa dev` and `routa start` construct the services once, before listening, and fail startup when the returned names differ from the contract's. `ctx.services` is frozen and cannot be reassigned; the services themselves stay mutable.
  - `onCleanup` registers release callbacks. Routa awaits them in reverse registration order and attempts every one. A factory failure runs the callbacks already registered, then fails startup with the factory's error. A listener failure, such as a taken port, logs `api.start_failed` and releases the services. An invalid listen option, such as a port out of range, releases the services and fails startup with the listener's error. Cleanup failures are logged as `services.cleanup_failed` and never replace the startup error. Process signals do not run cleanup yet.
  - `createApplication(routes, options)` in `@routa-ts/core/hono` creates one application instance with `fetch` and `dispose`. `dispose()` stops accepting requests, waits for accepted ones to settle, then runs cleanup once; repeated and concurrent calls share its outcome, and it rejects with an `AggregateError` when cleanup failed.
  - `ctx.services` is reserved even without services. TypeScript rejects middleware that provides `services` or passes it to `next()`, including through named bindings. `routa check` reports `ROUTA_CONTEXT_RESERVED`. Registration rejects a `services` provides schema hidden by a cast, and a request fails with `500` when `createContext`, `next()`, or a direct write claims `ctx.services`.
  - `routa check` now follows a `provides` that names a `const` object literal, locally or through an import, so its keys reach generated context. A `provides` it cannot read, such as a call or a spread, reports `ROUTA_MIDDLEWARE_PROVIDES_UNRESOLVED` instead of providing nothing.

  Migration: rename any middleware context key named `services`, and update the handlers that read it. Replace a `provides` built by a call or a spread with an object literal or a named `const` object literal.

- 293be7a: Add optional Bearer authentication. Configure `authentication` in `createRouta` with one principal schema and a `bearer()` scheme, and every route gets typed `ctx.auth`: anonymous without a credential, authenticated after your authenticator accepts one. A presented credential that is malformed, unsupported, or rejected returns `authenticationFailed` (`401`) with a `WWW-Authenticate` challenge. An inline `requireAuth()` guard returns `authenticationRequired` (`401`) for anonymous requests and narrows `ctx.auth` for the handler. `routa check` reads the scheme facts from source and reports `ROUTA_AUTH_*` diagnostics, and generated OpenAPI declares the security schemes, each operation's security, and both outcomes. Their problem bodies are the components `RoutaAuthenticationFailed` and `RoutaAuthenticationRequired`, so a `401` that composes them with each other or with your own component outcome gets a discriminator on the problem `type` with a `mapping` entry for every body; a schema of yours that claims one of those component names fails with `ROUTA_SCHEMA_COMPONENT_COLLISION`. Applications without `authentication` generate the same metadata and OpenAPI as before, and their own authentication middleware, even one named `requireAuth`, keeps working with or without it. Configuring `authentication` reserves `ctx.auth`, so middleware that provides `auth` fails with `ROUTA_CONTEXT_RESERVED`; a route outcome or middleware reject with status `401` must differ from the authentication outcomes by a required literal property, or `routa check` reports `ROUTA_RESPONSE_STATUS_AMBIGUOUS`; and the outcome name `authenticationFailed` is taken on every operation, and `authenticationRequired` on every operation behind `requireAuth()` (`ROUTA_OUTCOME_NAME_COLLISION`). `routa openapi breaking` now compares security requirements as alternatives: it reports an operation whose security refuses credentials the baseline accepted, such as `requireAuth()` behind an existing API-key requirement or one scheme replaced by another, and no longer reports one whose security includes the empty requirement `{}`.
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

- b117495: Add `custom()` credential schemes for credentials the built-in schemes do not read, such as HTTP Basic or a client certificate a trusted proxy forwards. A custom scheme declares one transport (a header, one `Authorization` auth-scheme, or a cookie), a static challenge override, and public OpenAPI metadata. Its optional synchronous `extract` receives only that value, and the credential it returns reaches `authenticate` typed. Custom schemes share priority, strict mode, `requireAuth` scheme lists, principal parsing, typed `ctx.auth`, challenges, and OpenAPI security with the built-in schemes. `routa check` and startup reject a transport another scheme already reads with `ROUTA_AUTH_TRANSPORT_OVERLAP`, and OpenAPI metadata that disagrees with the transport. An `Authorization` auth-scheme a custom scheme reads is not an unsupported credential.
- 7723ac4: Export `requireAuth` from a folder `middleware.ts` to protect every route below it: `export const signedIn = requireAuth({ schemes: ["session"] })`, or a re-export of a `const` another module binds to a literal call. The guard runs at its export position, before route and method middleware, and handlers below it get `ctx.auth` narrowed to the schemes they accept. Folder, route, and method guards compose by intersection: an operation accepts only the schemes every guard on its chain allows, Routa authenticates only credentials of those schemes, and a descendant cannot remove or widen an inherited requirement. Generated metadata, `ctx` types, OpenAPI security alternatives, and the automatic `401` outcomes follow the inherited requirement. `routa check` also reads a folder guard bound to a `const` alias or called on a namespace import of `@routa-ts/core` (`core.requireAuth()`), which inline guards and the `bearer`, `apiKey`, and `sessionCookie` descriptors in `src/routa.ts` accept too. It reports a folder guard it cannot read, such as a factory call at any depth, a conditional, a destructuring, or a `let` binding, with `ROUTA_AUTH_REQUIREMENT_UNRESOLVED`, names each guard's file in `ROUTA_AUTH_REQUIREMENT_EMPTY`, and warns with `ROUTA_AUTH_REQUIREMENT_WIDENED` when a guard lists a scheme an earlier guard excludes. In an application that configures authentication, each `routaRoutes` entry now lists `middlewareFiles`, every folder `middleware.ts` on the route's path, and startup (`routa dev`, `routa start`, and `createTestApp`) refuses a folder `requireAuth` guard export the metadata does not list, such as one package code builds, so a guard Routa would not run never leaves routes public. Routa recognizes and enforces a guard built with another copy of `@routa-ts/core`, such as a package's own dependency, like one from the application's copy. Metadata without `middlewareFiles` in such an application fails at startup and asks you to run `routa generate`. Applications without authentication keep their generated metadata and start as before. An application middleware named `requireAuth` stays ordinary middleware; the migration guide in Middleware covers moving to the built-in guard.
- e23a545: Generate a project-bound `createTestApp` that builds isolated, in-memory test applications with replaced services.

  - `routa check`, `routa generate`, `routa build`, and `routa dev` now also write `.routa/testing.gen.ts` for every project, and `routa generate` reports both files. It exports `createTestApp`, which needs no app argument and opens no listener. `const app = await createTestApp()` runs the production factories; `app.request("/orders", init)` sends a request through the real routes, middleware, validation, services, and serialization; `await app.dispose()` releases the instance. Import it as `.routa/testing.gen.js` from tests; `routa build` compiles it with the rest of `.routa/`. Commit it with the other generated files. Run `routa generate` after `routa scaffold`, which does not write it.
  - Replace whole scopes before construction with `createTestApp(testAppServices)` or `createTestApp({ services, routes: { "/orders": { services, methods: { post: { services } } } } })`. A replaced scope's original factory never runs. Omitted scopes keep their factories and receive replaced services through `ctx`. A replacement returns its scope's complete contract, and Routa checks its names at runtime as in production. TypeScript rejects an unknown path, an undeclared method, a scope without services, and an incomplete or mistyped factory. When a call slips past the types, `createTestApp` rejects an unknown path, method, or scope, or a value that is not a factory, before any factory runs. A replacement's returned names are checked when it runs, as in production, and its service members are never checked at runtime.
  - The file exports `ServicesFactory<Scope>`, each scope's factory type, keyed by `"application"`, a route path such as `"/orders"`, or a method and path such as `"POST /orders"`. Annotate a factory declared on its own, in a test or in application code, with it instead of repeating the contract or its context. It also exports `TestAppOptions`.
  - Each test application has its own factory calls and cleanup, on the production schedule: a failed application factory releases its registered cleanup and `createTestApp` rejects with its error; a failed route-file or method factory makes the matching `request` resolve with a `500` response after request cleanup; `request` settles after request cleanup; `dispose()` rejects new requests, drains accepted ones, then releases application services, shares one outcome across repeated and concurrent calls, and rejects with an `AggregateError` when cleanup failed. It sets no deadline, so hung work keeps it pending. Importing the file runs no application module or factory.
  - `@routa-ts/core/testing` exports `createTestApplication`, `ProjectModules`, and `TestApplication`, which the generated file uses. `@routa-ts/core/hono` exports `createProjectApplication`, which builds a project's application from a module loader; `routa dev`, `routa start`, and test applications all build through it. `ServiceReplacements`, `ProjectModuleLoader`, `CreateProjectApplicationOptions`, and `ProjectApplication` are exported with it.
  - `create-routa-ts` writes `.routa/testing.gen.ts` with the other generated files.

- 82769e1: Let middleware declare the services it requires, and check every placement.

  - `createMiddleware<Requirements>()` returns a typed helper: `const defineCacheMiddleware = createMiddleware<CacheRequirements>();`, then `defineCacheMiddleware({ requiresServices: ["cache"], ... })`. The inline `createMiddleware<CacheRequirements>()({ ... })` is equivalent. The helper infers `requires`, `provides`, `rejects`, and `input` like `createMiddleware`, and types the callback's `ctx.services` as `Readonly<CacheRequirements>`, so the middleware sees only the services it declared. TypeScript rejects a `requiresServices` list that misses, adds, or repeats a name, and a requirement interface with optional services or an index signature. The direct `createMiddleware({ ... })` form is unchanged, has no typed `ctx.services`, and rejects `requiresServices`. Reserved `ctx.services` checks and run result type checks apply to both forms.
  - `routa check` and `routa generate` read the helper form, named or inline, from source without running it. Filesystem middleware may require application services, route-file middleware also its route file's services, and method middleware also its method's. A required name that no earlier scope declares, including one only a later factory builds, reports `ROUTA_SERVICES_UNAVAILABLE`. A requirement interface follows the service contract rules and reports `ROUTA_SERVICES_CONTRACT_UNRESOLVED` and `ROUTA_SERVICES_CONTRACT_UNSUPPORTED`.
  - `.routa/routes.gen.ts` records each middleware's requirement interface as `requiresServices` in `routaRoutes`, and exports `RoutaServiceRequirementChecks`, one type check per placement. TypeScript fails the placement whose services have an incompatible type, so `routa check` reports it at that line. Placements are checked separately, so unrelated scopes may still give one name different types, and an implementation may have extra members. Projects without requirements get unchanged output. Requirement interfaces never reach OpenAPI.
  - Immediately before a middleware with `requiresServices` runs, Routa checks that its stage's `ctx.services` has every listed name. A missing name skips the callback, later factories, middleware, and the handler, and returns the standard `500` problem. The `http.error` log names the middleware, the service, the route, and the method. Routa checks names at runtime, not service members.
  - `HonoRoute` gains `middlewareNames`, the names messages use for the chain's middleware. `createProjectApplication`, which `routa dev`, `routa start`, and test applications build through, fills it with the export names `routa generate` read.

- 0c98450: Add route-file and method services, built once per request.

  - A route root and an inline `createRoute` accept `services`, declared with the same `defineServices` helper as application services: `const defineOrdersServices = defineServices<OrdersServices>();`, then `services: defineOrdersServices(factory)`. A request factory receives `{ ctx, onCleanup }`. `ctx` holds the context of the middleware before it, the services of earlier scopes, and the request logger, and no request input. TypeScript types each factory's `ctx` by where it runs, so a route-file factory cannot read its own services or its file's middleware context, and one method never sees another method's services.
  - For each request, Routa runs filesystem middleware, the route file's factory, the route file's middleware, the matched method's factory, the method's middleware, and the handler. Each stage keeps its own frozen `ctx.services`: middleware that reads it after `await next()` still sees only the services it started with. Concurrent requests get their own instances.
  - Routa releases request services after the response is serialized and the middleware chain has unwound, method services first, then route-file services, each in reverse registration order, before it returns the response. A cleanup failure is logged as `services.cleanup_failed` and keeps the response. A factory failure or a mapping with the wrong names skips the rest of the chain and returns the standard `500` problem without exposing the error, even when the factory threw a `ZodError`. The cleanup that factory registered is released with the scopes already built, after the chain unwinds. `dispose()` waits for active requests to finish their cleanup before releasing application services.
  - `routa check` and `routa generate` read request contracts from source without importing route files. `.routa/routes.gen.ts` adds a `services` entry to the route's `routaRoutes` item, types the handler's `ctx.services` per method, and exports `RoutaFactoryCtxByPath` for factory contexts. Routes without request services get unchanged output. Service contracts never reach OpenAPI.
  - Service names must be unique across the application, route-file, and method scopes one request combines. `routa check` reports `ROUTA_SERVICES_DUPLICATE`, and registration rejects a collision at runtime. Unrelated route files and methods may reuse a name. `ROUTA_SERVICES_UNRESOLVED` and the contract diagnostics also cover route-file and method declarations, and the warning `ROUTA_SERVICES_SPREAD_UNRESOLVED` reports a route root or method whose spread or non-literal computed key may hide `services`.
  - `HonoRoute` gains `services: { routeFile?, method? }`, each a `RequestServicesDeclaration` with its `factory`, `names`, and `after`, the number of middleware that run before it.

- 3f43583: Add API-key and session-cookie authentication. `apiKey({ header, authenticate })` reads an API key from one request header, and `sessionCookie({ cookie, authenticate })` reads a session from one request cookie. Both use the same authenticator, principal schema, `ctx.auth`, failure, and challenge contract as `bearer()`. When a request presents several credentials, Routa selects the first by `authentication.priority`, which defaults to declaration order, and runs only that authenticator. It never falls back after a rejection. `multipleCredentials: "reject"` answers `ambiguousCredentials` (`400`) instead, before any authenticator runs. An inline `requireAuth({ schemes })` now also restricts which presented credentials Routa considers, so a valid credential of another scheme never authenticates the operation. Challenges default to `ApiKey` and `Session`, with an optional static `realm`. `routa check` reports overlapping transports, invalid header and cookie names, unknown, duplicate, or missing `priority` entries (`ROUTA_AUTH_PRIORITY_INVALID`), and guards on one operation that allow no scheme in common. Generated OpenAPI declares each scheme as a separate security alternative in priority order. `.routa/routes.gen.ts` exports `routaMultipleCredentials`, and startup refuses a `multipleCredentials` mode in `src/routa.ts` that differs from it. `CredentialChallenge` types the challenge override all three descriptors share. Its problem body is the component `RoutaAmbiguousCredentials`, which a `400` of your own can share through a `type` discriminator.
- 0a4e02f: Let a named outcome declare its response headers.

  - An outcome's `headers` is a Zod object keyed by lowercase header names with string, number, or boolean values (or literals and enums of them). The handler result's `headers` is required when any declared header is required, optional when all are, and forbidden when the outcome declares none. `response.name(data, headers)` and, for a bodyless outcome, `response.name(headers)` build the result. Outcomes without `headers` keep their current source.
  - Routa serializes each value to one header string, and bodyless outcomes can send their declared headers without receiving content headers. Declared names, required headers, and safe values (no line breaks, no surrounding whitespace, finite numbers) are checked in every mode. Zod parsing and the comparison with your value follow `responseValidation` like the body, so a header schema must not change values either.
  - A header has one owner. Routa owns `content-type`, `content-length`, `transfer-encoding`, `connection`, and `set-cookie`, and with `lifecycleHeaders` on it owns `deprecation`, `sunset`, and the successor `link`. A declaration that claims one, declares a name that is not lowercase, declares two names that differ only in case, or declares a value that is not a string, number, or boolean fails. TypeScript catches the rules it can know from the declaration alone: reserved names, names that are not lowercase, and values that are not scalars. `routa check` (`ROUTA_RESPONSE_HEADER_NAME`, `_COLLISION`, `_RESERVED`, `_LIFECYCLE`, `_VALUE`) and app registration also catch conflicts with lifecycle headers, which depend on the application's `lifecycleHeaders` setting and the route's `deprecation`, so TypeScript cannot see them. `routa check` treats any `lifecycleHeaders` value other than an omitted key or a literal `false` as possibly on, and a `createRouta` config it cannot read (a variable, a call, a spread, or a computed key) the same way. A default config with no local `createRouta` call, including a re-export, also counts as possibly on. A result that writes an undeclared header, the same header in two cases, or a header a lifecycle header also writes fails as invalid handler output instead of merging or overwriting.
  - Declared headers become Header Objects in the generated OpenAPI response, with the header's schema, `required`, and description. All response headers, declared and lifecycle, now leave through one finalization step.
  - `routa check` accepts a `headers` field in returned results next to `type` and `data`.

  Migration: none for existing outcomes. If an outcome already declared nothing, nothing changes. To send a header such as `etag` or `retry-after`, declare it in the outcome's `headers` and return it from the handler instead of setting it elsewhere.

## 0.5.0

### Minor Changes

- 2fee4d3: Reject unsupported route-root method keys passed through intermediate objects, as well as object literals. This makes the existing OPTIONS restriction apply consistently.

### Patch Changes

- fde4d67: Require Zod 4.6.7 for route contracts. Oversized arrays, sets, and maps now fail their leading upper size checks before parsing elements.

## 0.4.1

### Patch Changes

- dd633db: Require Zod 4.6.5 for route contracts. Date-time input now requires seconds in RFC 3339 timestamps.

## 0.4.0

### Minor Changes

- cab89de: Add typed response builders to route handlers. Return `response.ok(data)` for an outcome named `ok`, with methods and payload types inferred from the route's `responses`. Builders create ordinary named results without sending a response; existing `{ type, data }` returns remain supported.

  This is a pre-1.0 source-breaking change for code that manually constructs `RouteHandlerArgs` or directly calls a route's `run`: the arguments now require `response`. Supply one builder per declared outcome, each returning `{ type, data }` for its outcome. For example, an `ok` outcome needs `ok: (data) => ({ type: "ok", data })`. Use `ResponseBuilders<typeof route.responses>` to type a test's builder object, or pass `typeof route.responses` as the third type parameter of `RouteHandlerArgs` when annotating the complete arguments. Routa supplies these builders automatically during request execution, so existing handlers do not need migration.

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
