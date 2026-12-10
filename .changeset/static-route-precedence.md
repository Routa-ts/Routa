---
"@routa-ts/core": patch
---

Match static path segments before dynamic ones regardless of file order. A root route such as `src/routes/$slug/` (`/:slug`) no longer answers `GET /status` or `GET /links` when those routes exist. Paths are compared segment by segment, and the first segment where one path is static and the other is a parameter decides which route answers.

A request for a static path with an undeclared method now gets that path's `405` instead of reaching a dynamic route: with only `POST /links` declared beside `/:slug`, `GET /links` answers `405` with `Allow: OPTIONS, POST`.
