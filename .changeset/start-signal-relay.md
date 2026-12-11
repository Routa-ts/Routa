---
"@routa-ts/cli": patch
---

Stop the server when `routa start` receives SIGTERM or SIGINT. The CLI forwarded nothing to its runtime child, so `kill <pid>`, `docker stop`, and systemd exited the CLI and left the server listening. The CLI now forwards both signals to the runtime and exits as the runtime does: with its exit code, or `128` plus the signal number.
