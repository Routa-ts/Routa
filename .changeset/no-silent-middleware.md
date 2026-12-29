---
"@routa-ts/cli": minor
---

Read every form of middleware, or refuse it with a diagnostic. Before, `routa check` passed while some middleware was missing from the generated chain, so it never ran.

- A folder `middleware.ts` export that is an alias of middleware, such as `export const audit = sharedAudit`, or that calls `createMiddleware` under another name, now runs. An alias beside an export of the same middleware still adds nothing.
- `routa check` reports `ROUTA_MIDDLEWARE_UNRESOLVED` for any other folder export whose type is a middleware contract: a default export, a factory result, `createMiddleware(options)`, a conditional, a destructured export, a `let` alias, a contract object without `createMiddleware`, and middleware from a package or path alias. An export typed `any` or `object` is refused when it may be middleware. Schemas, settings, functions, and objects that hold ordinary middleware are still ignored.
- Middleware `requires`, `openapi`, `security`, and `permissions` given through a `const`, local or imported, are read. Before, they were dropped, so permissions were missing from OpenAPI and order was not checked. A value Routa cannot read is an error, and so is a spread that sets one of them.
- A spread or computed key in a route file that may set `middleware`, or may add or replace an HTTP method, is an error instead of being ignored.

Migration:

- Review folder exports before upgrading: middleware that was skipped before now runs or fails `routa check`. Remove the export if it is not meant to run.
- Export folder middleware by name, as `export const audit = createMiddleware({ ... })`, or re-export it through a relative import.
- Write each HTTP method out in the route root instead of spreading an object of methods into it.
