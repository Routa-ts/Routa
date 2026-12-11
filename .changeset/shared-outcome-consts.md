---
"@routa-ts/cli": minor
---

Read a shared outcome `const`. A route's `responses` and a middleware's `rejects` can name a `const` object, as `notFound` or `missing: notFound`, declared in the same file or exported from a project module imported through a relative path, so one `404` can serve every route. `routa check`, generated metadata, and OpenAPI read it like an outcome written in place, and its schema, headers, and cookies resolve in the file that declares it. An outcome imported from a package or tsconfig path alias reports `ROUTA_SCHEMA_UNSUPPORTED` naming the specifier, a default import names the import form and asks for a named import, one that names anything other than a `const` object, such as a `let`, names the outcome, and a status that is not a number literal names the outcome and the file that declares it.
