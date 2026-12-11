---
"@routa-ts/cli": patch
---

Say what changed in `routa openapi check` drift. `schema changed` now names the parts: `parameters`, `request body`, a response's headers by name with `added`, `removed`, or `changed`, and the rest of a response as `body`, such as `OPENAPI_DRIFT: GET /status schema changed: response 200 headers (x-request-id added)`. A status the baseline lacks now reads `response 422 added` instead of `response 422`.
