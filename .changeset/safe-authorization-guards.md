---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Add `createAuthorizationMiddleware` and the ordinary middleware prerequisite `requiresPrincipal: true`. Place either after `requireAuth()`. Policies return a boolean and the default denial is a no-store 403. Multiple middleware can reuse the same named rejection declaration. Independent declarations still need distinct names. Existing OpenAPI permissions remain documentation only.

`ctx.auth.principal` is now a per-request copy when the principal is a plain object, with read-only `id` and `type`: a direct assignment is a type error and throws a `TypeError`. Routa never writes to the object your authenticator or schema returned. A class instance or an object with getters is passed through unchanged, and Routa compares its `id` and `type` before each policy. In folder middleware files, `routa check` now refuses principal guards exported through `let`, `var` or `export default`, or reached through bindings it cannot follow, instead of leaving them out of the chain. A guard contract must declare its fields as plain properties, without computed keys, accessors or spreads. Route middleware given as a `const` array, local or imported, as `{ middleware }` shorthand, or through a const spread is now read with the runtime's precedence; a member Routa cannot read that could replace a known list fails `routa check`. For all middleware, `requires: [...] as const` is now read instead of being treated as empty, so `routa check` can report ordering or missing-context errors it missed before, a reject object shared by several middleware is one outcome instead of a name collision, and generated rejects record the `source` of shared declarations, so regenerating may change `routes.gen.ts`.

Migration:

- When you add `requiresPrincipal: true`, a `ZodError` from the policy itself produces a private `500` instead of a validation `400`. Declare request validation in `input` to keep returning `400` for invalid input.
- If middleware or a handler assigns to `ctx.auth.principal.id` or `.type`, normalize the value in the principal schema instead, such as `id: z.string().trim()`, or keep the derived value in your own context key.
- If your principal schema returns your own plain object, such as through `z.any()`, `ctx.auth.principal` is a copy of it. Code that looks the principal up by object identity, or a proxy that computes claims, should use a class instance or put those claims in the schema's output. A copy of a plain object preserves property descriptors but loses proxy write traps. If a proxy blocks changes to a claim, make the property non-writable on the schema output or freeze that output before returning it. Freeze nested values separately if they also need protection.
- If a folder `middleware.ts` exports a principal guard with `let`, `var` or `export default`, export it by name with `const`.
- If `routa check` now reports `ROUTA_MIDDLEWARE_ORDER` for middleware with `requires: [...] as const`, provide that context key before the middleware on every route that uses it.
- If `routa check` reports a computed middleware field, write the field directly, for example `rejects` instead of `[key]` for `const key = "rejects"`. Computed contract fields could previously disappear from generated metadata and OpenAPI.
