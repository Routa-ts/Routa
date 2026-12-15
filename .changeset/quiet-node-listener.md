---
"@routa-ts/core": minor
"@routa-ts/cli": minor
"create-routa-ts": minor
---

Start a generated application with `startServer(app)` from `@routa-ts/core/node`.
Regenerate and commit `.routa/app.gen.ts`. Rename any middleware or low-level `createContext()` key named
`signal` before upgrading. Routa now supplies a readonly `ctx.signal` for cooperative
shutdown. Use `closed` to wait for actual completion after a shutdown deadline.
