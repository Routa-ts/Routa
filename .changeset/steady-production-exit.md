---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Drain requests and release services on SIGTERM or SIGINT in `routa start`. Rebuild with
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
