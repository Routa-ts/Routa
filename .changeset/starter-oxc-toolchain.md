---
"create-routa-ts": minor
---

New projects lint with type-aware Oxlint and format with Oxfmt instead of Biome. The starter writes `.oxlintrc.json` and `.oxfmtrc.json`, and `lint` now runs `oxlint && oxfmt --check`. Its `tsconfig.json` sets `rootDir` so TypeScript 7 accepts a starter created with `--no-openapi`. Existing projects are unchanged.
