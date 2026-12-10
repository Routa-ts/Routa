---
"@routa-ts/cli": patch
---

Read `.exactOptional()` and `z.exactOptional()` in contract schemas. Zod's answer to `exactOptionalPropertyTypes` reported `ROUTA_SCHEMA_UNSUPPORTED`; it now documents like `.optional()`, leaving the property out of `required`.
