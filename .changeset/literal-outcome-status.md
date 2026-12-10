---
"@routa-ts/core": minor
---

Require a number literal `status` in route outcomes and middleware rejects at the type level. An outcome object kept in a variable without `as const` has its status widened to `number`, which loses the exact status for `response` helpers and results. `createRoute` and `createMiddleware` now report it: `The status must be a number literal such as 404. A shared outcome object needs as const, or TypeScript widens its status to number.`

Migration:

- If you pass `createRoute` or `createMiddleware` an outcome or `responses` object held in a variable, add `as const` to it. Outcomes written inline are unaffected, and `routa check` already required literal statuses in route files.
