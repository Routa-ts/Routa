---
"@routa-ts/cli": minor
---

Document the input middleware declares. An operation's OpenAPI parameters and request body, the `inputs` in `.routa/routes.gen.ts`, and `routa routes` now include the `input` of every middleware in its chain. Before, only the route's own `input` appeared, although every middleware parsed the request.

When a route and its middleware declare the same location, Routa combines the schemas. A field is required if any schema requires it, and one body must satisfy every body schema. `routa check` reports the new `ROUTA_INPUT_CONFLICT` when the schemas share no value, and `ROUTA_SCHEMA_UNSUPPORTED` when one OpenAPI parameter cannot describe them.

An `input` object can also be a `const`, local or imported, on routes and middleware. A whole parameter location with `.catch()`, such as `query: z.object({ ... }).catch({ ... })`, documents its parameters as optional, because a request without them passes. A body with `.catch()` still documents the body it expects.

Migration:

- Run `routa generate`, then `routa openapi check` to see what your operations gain. `routa openapi breaking` reports `OPENAPI_REQUIRED_INPUT` for inputs middleware already required, because the baseline did not list them. Update the baseline with `routa openapi breaking --update-baseline`.
- A middleware `input` schema now follows the same rules as a route's, so one Routa cannot read, such as a schema from a package, fails `routa check`.
