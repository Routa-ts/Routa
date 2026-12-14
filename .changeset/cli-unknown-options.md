---
"@routa-ts/cli": patch
---

Every `routa` command now checks its options before doing any work. An option the command does not accept exits `1` with the command's usage instead of being ignored, and an option that belongs to another command names it: `routa openapi check --update-baseline` points to `routa openapi breaking --update-baseline`. `--help` or `-h` after a command prints the command list instead of running the command.
