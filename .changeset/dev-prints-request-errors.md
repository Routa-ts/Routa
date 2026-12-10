---
"@routa-ts/core": minor
"@routa-ts/cli": minor
---

Print unexpected request errors in `routa dev` when `src/routa.ts` sets no `onRequestError`. Routa's `http.error` event leaves the error's name, message, and stack out, so a handler throw in development showed only `unexpected_failure` and `handler`. `routa dev` now prints the failed request and the thrown value, stack included, to the terminal. `routa start` and `createTestApp` are unchanged, and setting `onRequestError` replaces the output. `createProjectApplication` takes the new `defaultOnRequestError` option, which `routa dev` uses.

The `TypeError` for an `onRequestError` that is not a function now ends `Omit it to use Routa's default, which prints each failure in routa dev and reports nothing elsewhere.` instead of `Omit it to report nothing.`
