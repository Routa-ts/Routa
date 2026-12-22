---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Add `createAuthorizationMiddleware` and the ordinary middleware prerequisite `requiresPrincipal: true`. Place either after `requireAuth()`. Policies return a boolean and the default denial is a no-store 403. Multiple middleware can reuse the same named rejection declaration. Independent declarations still need distinct names. Existing OpenAPI permissions remain documentation only. An authenticated principal's `id` and `type` are now read-only for later middleware; assigning to them is a type error and throws a `TypeError`; normalize them in the principal schema instead. In folder middleware files, `routa check` now refuses principal guards exported through `let` or `var` or reached through bindings it cannot follow, and middleware aliases it follows through `let` or `var`, instead of leaving them out of the chain.
