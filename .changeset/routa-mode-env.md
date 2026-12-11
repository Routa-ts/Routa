---
"@routa-ts/cli": minor
---

Set `ROUTA_MODE` to `dev` or `start` in the server's environment, so `src/routa.ts` can tell `routa dev` from `routa start`, for example to load `pino-pretty` only in development, without a `NODE_ENV=` prefix in package scripts that Windows shells do not run. The logging guide shows that recipe with `pino-pretty` as a development dependency.
