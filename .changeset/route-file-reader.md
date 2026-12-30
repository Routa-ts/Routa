---
"@routa-ts/cli": patch
---

Read every route method Routa can see, and report the ones it cannot.

- A route file that imports `createRoute` under another name, such as `import { createRoute as defineRoute } from "@routa-ts/core"`, keeps its methods in `.routa/routes.gen.ts`, checks, and generated OpenAPI. Before, `routa check` and `routa generate` dropped those methods without a diagnostic.
- `routa check` and `routa generate` report the new `ROUTA_ROUTE_METHOD_UNRESOLVED` error for an HTTP method key whose value is not a `createRoute({ ... })` call from `@routa-ts/core`, such as a `createRoute` re-exported from the project's own module, instead of leaving the method out.
- `createRouteRoot` is recognized only when imported from `@routa-ts/core`, under any name or through a namespace import. A route file that calls one re-exported from another module now reports `ROUTA_ROUTE_CONFIG_UNRESOLVED`.
- When a route file repeats a method key as an explicit property, every check reads the last one, as the module does when it runs. A method that a spread or computed key in the route root may add or replace reports `ROUTA_ROUTE_METHOD_UNRESOLVED`.

Migration:

- If you re-export `createRoute` or `createRouteRoot` from a module of your own, import them from `@routa-ts/core` in route files instead.
