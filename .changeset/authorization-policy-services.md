---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Add `createAuthorizationMiddleware<Requirements>()` so a policy and its denial result can call application services listed in `requiresServices`. `routa check` verifies each guard's services are available where it runs, as it does for `createMiddleware<Requirements>()`.
