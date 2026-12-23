---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Add `createAuthorizationMiddleware` and the ordinary middleware prerequisite `requiresPrincipal: true`. Place either after `requireAuth()`. Policies return a boolean and the default denial is a no-store 403. Multiple middleware can reuse the same named rejection declaration. Independent declarations still need distinct names. Existing OpenAPI permissions remain documentation only.

An authenticated principal's `id` and `type` are now read-only for every later middleware, policy and handler: a direct assignment is a type error (a class principal with private members keeps its declared type), and an assignment throws a `TypeError` unless the principal cannot be redefined, such as a frozen one or one with a non-configurable accessor, in which case Routa compares `id` and `type` before each policy. In folder middleware files, `routa check` now refuses principal guards exported through `let`, `var` or `export default`, or reached through bindings it cannot follow, instead of leaving them out of the chain. A guard contract must declare its fields as plain properties, without computed keys, accessors or spreads. Route middleware given as a `const` array, local or imported, as `{ middleware }` shorthand, or through a const spread is now read with the runtime's precedence; a member Routa cannot read that could replace a known list fails `routa check`. For all middleware, `requires: [...] as const` is now read instead of being treated as empty, so `routa check` can report ordering or missing-context errors it missed before, a reject object shared by several middleware is one outcome instead of a name collision, and generated rejects record the `source` of shared declarations, so regenerating may change `routes.gen.ts`.

Migration:

- If middleware or a handler assigns to `ctx.auth.principal.id` or `.type`, normalize the value in the principal schema instead, such as `id: z.string().trim()`, or keep the derived value in your own context key.
- If a folder `middleware.ts` exports a principal guard with `let`, `var` or `export default`, export it by name with `const`.
- If `routa check` now reports `ROUTA_MIDDLEWARE_ORDER` for middleware with `requires: [...] as const`, provide that context key before the middleware on every route that uses it.
