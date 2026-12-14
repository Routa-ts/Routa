---
"@routa-ts/cli": patch
"create-routa-ts": patch
---

`routa build` compiles with `tsconfig.build.json` when the project has one, and new projects get one that extends `tsconfig.json` and leaves out `*.test.ts` and `.routa/testing.gen.ts`. `*.test.ts` files and the test helper now stay out of `dist/` unless application code imports them, and `routa check` still type-checks tests through `tsconfig.json`. Existing projects keep compiling everything `tsconfig.json` includes until they add the file, shown in the installation guide.
