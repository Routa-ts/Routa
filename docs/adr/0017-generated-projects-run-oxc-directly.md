# Generated projects run Oxc directly

Projects created by `create-routa-ts` lint with Oxlint and format with Oxfmt, the same tools that check the Routa repository and its examples. They install and run them directly rather than through Vite Plus. A starter is application code, and Vite Plus would also pick its task runner, test runner and build setup. Oxlint runs type-aware so unawaited and misused promises in async handlers and middleware fail lint. `lint` runs the linter and then a format check, as `biome check` did, and imports are no longer organized automatically.

We chose this over keeping Biome, which gave contributors, docs and agents one toolchain in the repository and another in every new project. We also rejected generating Vite Plus projects, because that would make the starter's toolchain Routa's decision when only route contracts are.
