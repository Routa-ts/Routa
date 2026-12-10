---
"@routa-ts/cli": patch
---

Read `z.enum()` values from a `const` array, such as `const eventTypes = ["created", "deleted"] as const`, declared in the same file or imported through a relative path. Only inline arrays were read before; any other argument still reports `ROUTA_SCHEMA_UNSUPPORTED`, and values imported from a package or path alias name that specifier and suggest declaring them in the project.
