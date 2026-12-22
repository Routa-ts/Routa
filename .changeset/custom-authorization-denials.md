---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Add `denial` to `createAuthorizationMiddleware` for a custom rejection, returned as a fixed result or from a function called only after the policy denies. Add `authorizationDeniedHead`, a bodyless no-store 403 for guards that explicit `HEAD` operations reach. `routa check` reads denials without running them, projects them into OpenAPI, and names the bodyless denial when an explicit `HEAD` reaches a bodyful guard.
