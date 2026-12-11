---
"@routa-ts/cli": minor
---

Let `routa openapi breaking --update-baseline` create the first `.routa/openapi-baseline.json`. A project created without the starter OpenAPI file, an app that adopted Routa, or a second app in a monorepo had no way to start contract checks: both OpenAPI commands answered `Missing .routa/openapi-baseline.json. Run routa scaffold first.`. With no baseline, `--update-baseline` now writes one and prints `OpenAPI baseline created.`, and the missing-baseline message points to that command.
