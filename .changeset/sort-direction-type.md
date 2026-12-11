---
"@routa-ts/core": patch
---

Type `Sort()`'s parsed `direction` as `"asc" | "desc"` instead of `string`, as the reference documents, so the parsed query passes to functions typed with that union.
