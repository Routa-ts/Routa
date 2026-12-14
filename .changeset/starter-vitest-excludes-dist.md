---
"create-routa-ts": patch
---

New projects include a `vitest.config.ts` that excludes `dist/`, so each test runs once after `routa build` compiles test files there. Before this, `npm test` ran every test a second time from `dist/`. Existing projects can add the same file, shown in the installation guide.
