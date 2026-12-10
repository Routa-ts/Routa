---
"@routa-ts/cli": minor
---

Accept redirect-only routes. A method whose outcomes include `301`, `302`, `303`, `307`, or `308` no longer reports `ROUTA_MISSING_SUCCESS_RESPONSE` when it declares no `2xx` outcome, so a short link can answer only `302` or `404`. The message now reads `is missing a 2xx success or redirect response.`
