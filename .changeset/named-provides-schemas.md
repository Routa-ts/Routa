---
"@routa-ts/cli": minor
---

Type middleware `provides` keys whose schema is named. `provides: { report: Report }` now types `ctx.report` as `z.output<typeof Report>` in handlers, later middleware, and authorization policies, whether `Report` is imported, exported by the same file, or a private `const`. Before, the key was `unknown`.

- Parts of an inline schema that Routa could not read, such as `z.string().min(1)`, `z.uuid()`, `z.date()`, or a nested named schema, get their output type instead of `unknown`. Other inline schemas keep the types they had.
- `routa check` reports `ROUTA_MIDDLEWARE_PROVIDES_UNRESOLVED` for a private schema whose output uses a type no other module can name, and warns about an inline one.

Migration:

- Run `routa generate`. If a handler cast such a context key from `unknown`, TypeScript may report the cast. Remove it.
- If `routa check` reports a private schema, export it.
