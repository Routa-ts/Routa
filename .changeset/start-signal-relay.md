---
"@routa-ts/cli": patch
---

Stop the server when `routa start` receives SIGTERM or SIGINT. The CLI forwarded nothing to its runtime child, so `kill <pid>`, `docker stop`, and systemd exited the CLI and left the server listening. The CLI now waits for the runtime to stop. A clean interruption exits 0. An unexpected signal that terminates the running server returns `128` plus the signal number.
