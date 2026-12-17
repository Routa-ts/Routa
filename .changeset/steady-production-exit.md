---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Drain requests and release services on SIGTERM or SIGINT in `routa start`. Rebuild
with `routa build` to include the generated application definition. Update process
supervisors that expected 143 or 130 to accept 0 after clean shutdown and 1 on
startup, listener or cleanup failure or deadline expiry. Allow more time than
`lifecycle.shutdownTimeoutMs` (30 seconds by default) before forcing termination.

Remove application signal handlers that call `process.exit()` under `routa start`.
Move resource release to `onCleanup` so shutdown can finish draining.

Production now emits `api.failed` instead of `api.start_failed`, omits the host
from `api.started`, and writes a safe terminal diagnostic on failure even with
logging disabled. Custom executables can await `server.shutdownReport` to observe
automatic shutdown without initiating it. Only `closed` proves completion.

Production no longer prints the error a service factory throws, because its message may
hold a credential. Log safe details in the factory and rethrow to keep the cause.

Production now imports configuration before route modules. Development still loads
routes first. Import environment setup directly where module-level values need it.

Production summarizes source validation errors. Run `routa check` for full diagnostics.
