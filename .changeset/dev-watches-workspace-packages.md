---
"@routa-ts/cli": minor
---

Restart `routa dev` when a workspace package the project depends on changes. The dev server watched only `src/` and the generated metadata, so editing or rebuilding a linked package kept the old code running. It now also watches the files of every dependency whose `node_modules` entry links to a folder outside `node_modules`, skipping that package's own `node_modules` and dot folders.
