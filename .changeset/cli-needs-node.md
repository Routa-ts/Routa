---
"@routa-ts/cli": patch
---

Stop with a clear message when Bun runs the CLI. `bun --bun run dev` failed inside TypeScript's native API with `undefined is not an object (evaluating 'stdout._handle.fd')`. Every command except `routa create` now stops with `Routa's CLI runs on Node.js 24 or later, and Bun 1.4.5 is running it.` and points to `bun run dev`, which starts the CLI under Node. The docs state that the CLI requires Node.js.
