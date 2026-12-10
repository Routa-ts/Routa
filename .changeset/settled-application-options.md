---
"@routa-ts/core": patch
---

Read authentication once, before the services factory runs.

- `createApplication`, `createProjectApplication`, and `routa start` now read and check `authentication`, with the logger, `correlation`, and `onRequestError`, once before the application services factory runs. An invalid authentication configuration, or a correlation header a credential scheme reads, now rejects without constructing any service.
- The schemes Routa checks against `.routa/routes.gen.ts` at startup are the schemes requests authenticate with. Before, startup read `authentication` again after the services factory, so a scheme a getter added once the factory ran could authenticate requests although the generated metadata, types, and OpenAPI did not declare it. Such a scheme is now ignored.

Migration:

- If your `authentication` config depends on state the services factory sets, compute that state in `src/routa.ts` instead. Authenticators still run per request and may read anything at that point.
