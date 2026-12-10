---
"create-routa-ts": minor
"@routa-ts/cli": patch
---

Scaffold into a workspace as a workspace package. When a directory above the new project has `pnpm-workspace.yaml` or a `package.json` with `workspaces`, `create-routa-ts` leaves `.nvmrc`, `.vscode/`, and `.yarnrc.yml` to the workspace root, does not offer `git init` by default, runs the install from the root, and prints the root's commands, such as `npm run dev -w services/api` or `pnpm --filter api dev`.

`ROUTA_PROJECT_REQUIRED` now suggests the create command of the package manager that ran Routa, such as `npm create routa-ts@latest`, and `pnpm create routa-ts@latest` when no package manager ran it, and, run from a workspace root, names the Routa projects it finds below it.
