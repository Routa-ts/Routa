---
"@routa-ts/cli": patch
"create-routa-ts": patch
---

Report Plug'n'Play installs instead of failing inside TypeScript. Routa runs TypeScript 7, which resolves packages only from `node_modules`, so a Plug'n'Play project failed `routa check`, `dev`, and `build` with errors such as `TS2688: Cannot find type definition file for 'node'`.

- `routa check`, `routa dev`, and `routa build` find a `.pnp.cjs` file at or above the project, before any directory with its own `node_modules`, and stop with `ROUTA_PNP_UNSUPPORTED` before running TypeScript.
- `create-routa-ts` writes `.yarnrc.yml` with `nodeLinker: node-modules` when Yarn 2 or later creates a standalone project, so Yarn installs into `node_modules`. Inside a workspace it leaves the linker to the workspace root.

Migration:

- In an existing Yarn 2+ project on Plug'n'Play, add `nodeLinker: node-modules` to `.yarnrc.yml` and reinstall. In a Yarn workspace, set it in the root `.yarnrc.yml`.
