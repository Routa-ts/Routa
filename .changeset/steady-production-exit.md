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

Production no longer prints the error behind a startup failure, because its message may hold
credentials. This covers configuration and module imports, project mismatches, service
factories, route registration and the listener. A failed application cleanup in production
now logs `api.failed` with `code: "cleanupFailed"` and `phase: "applicationCleanup"` instead
of `services.cleanup_failed`. It logs one event per failed callback instead of one event
with `failureCount`. Request cleanup failures still log `services.cleanup_failed`, once
their callbacks settle, and during shutdown also `api.failed` with `phase: "requestCleanup"`
for each failed callback. For a cleanup alert, count `api.failed` events with code
`cleanupFailed` by phase, or read `failureCounts` from the shutdown report. The terminal
diagnostic's `failureCount` covers every lifecycle failure. `api.failed` has a code and
phase, and sometimes a file or reason, instead of `error`, `host` and `port`. `routa dev`
still prints errors from configuration, modules, factories and registration. The Run and
Start guide shows how to reproduce these errors in the failing environment.

Production now imports configuration before route modules. Development still loads
routes first. Import environment setup directly where module-level values need it.

Production summarizes source validation errors. Run `routa check` for full diagnostics.
