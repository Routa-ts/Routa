---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Add `createAuthorizationMiddleware` and the ordinary middleware prerequisite `requiresPrincipal: true`. Place either after `requireAuth()`. Policies return a boolean and the default denial is a no-store 403. Multiple middleware can reuse the same named rejection declaration. Independent declarations still need distinct names. Existing OpenAPI permissions remain documentation only. An authenticated principal's `id` and `type` are now read-only for later middleware; assigning to them throws a `TypeError`. Middleware exported through `let` or `var`, or an alias of one, now fails `routa check` instead of being left out of the chain.
