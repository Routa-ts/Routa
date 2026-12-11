---
"create-routa-ts": minor
"@routa-ts/cli": patch
---

Scaffold into a workspace as a workspace package. When the nearest directory above the new project with `pnpm-workspace.yaml` or a `package.json` with `workspaces` lists the project's folder in its package patterns, `create-routa-ts` leaves `.nvmrc`, `.vscode/`, and `.yarnrc.yml` to the workspace root, defaults to skipping `git init`, runs the install from the root, and prints the root's commands, such as `npm run dev -w services/api` or `pnpm --filter api dev`. A folder the patterns do not list gets a standalone project, as before.

`ROUTA_PROJECT_REQUIRED` now suggests the create command of the package manager that ran Routa, such as `npm create routa-ts@latest`, and `pnpm create routa-ts@latest` when no package manager ran it, and, run from a workspace root, names the Routa projects it finds below it.
