---
"create-routa-ts": patch
"@routa-ts/cli": patch
---

Print usage for `create-routa-ts --help` (and `-h`, and `routa create --help`) instead of creating `./routa-app` with defaults. An unknown option now fails with `Unknown option "<flag>".` before anything is written.
