---
"@routa-ts/core": minor
"@routa-ts/cli": minor
"create-routa-ts": minor
---

Start a generated application with `startServer(app)` from `@routa-ts/core/node`.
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
