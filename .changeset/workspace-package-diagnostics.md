---
"@routa-ts/cli": patch
---

Name the package or tsconfig path alias behind schema and middleware diagnostics. A route schema imported from a workspace package, directly or through a `schemas.ts` re-export, now reports `ROUTA_SCHEMA_UNRESOLVED` with the package specifier and suggests declaring the schema in the project and checking it with `satisfies z.ZodType<T>`, instead of suggesting a relative import or reporting a missing `export const`. Middleware imported from a package reports `ROUTA_MIDDLEWARE_UNRESOLVED` with the specifier and suggests declaring the `createMiddleware` contract in the project. A new Monorepos guide shows where contracts live in a workspace.
