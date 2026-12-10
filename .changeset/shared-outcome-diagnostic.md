---
"@routa-ts/cli": patch
---

Name the outcome when a route or middleware reject refers to a shared constant, such as `responses: { notFound }`. `ROUTA_SCHEMA_UNSUPPORTED` now says `route outcome "notFound" refers to a value instead of an inline object` and suggests writing the outcome inline, instead of listing supported Zod constructs.
