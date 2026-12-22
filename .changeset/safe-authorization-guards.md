---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Add `createAuthorizationMiddleware` and the ordinary middleware prerequisite `requiresPrincipal: true`. Place either after `requireAuth()`. Policies return a boolean and the default denial is a no-store 403. Multiple middleware can reuse the same named rejection declaration. Independent declarations still need distinct names. Existing OpenAPI permissions remain documentation only.

An authenticated principal's `id` and `type` are now read-only for every later middleware, policy and handler: assigning to them is a type error and throws a `TypeError`. In folder middleware files, `routa check` now refuses principal guards exported through `let`, `var` or `export default`, or reached through bindings it cannot follow, and middleware aliases it follows through `let` or `var`, instead of leaving them out of the chain.

Migration:

- If middleware or a handler assigns to `ctx.auth.principal.id` or `.type`, normalize the value in the principal schema instead, such as `id: z.string().trim()`, or keep the derived value in your own context key.
- If a folder `middleware.ts` exports a principal guard with `let`, `var` or `export default`, or exports a middleware alias through `let` or `var`, export it by name with `const`.
