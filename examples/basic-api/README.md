# basic-api

Routa API generated with `pnpm create routa-ts@latest`.

## Development

```sh
pnpm install
pnpm dev
```

`pnpm dev` runs `routa dev`, which validates the route graph, generates Routa metadata, typechecks, and starts the internal development server.

## Scripts

```sh
pnpm dev
pnpm start
pnpm check
pnpm build
pnpm lint
pnpm format
pnpm openapi:check
```

## Routes

`src/routa.ts` is the user-owned Routa entry point. Routes live in `src/routes`.

```txt
src/routa.ts
src/routes/status/route.ts
src/routes/status/schemas.ts
src/routes/users/route.ts
src/routes/users/schemas.ts
src/routes/users/$userId/route.ts
src/routes/users/$userId/schemas.ts
src/routes/users/$userId/posts/route.ts
src/routes/users/$userId/posts/schemas.ts
```

Routa owns generated project metadata in `.routa/`. Commit those files so OpenAPI drift and regeneration safety work across machines.

## Production shutdown

Run `pnpm build`, then run `./node_modules/.bin/routa start` and press Ctrl+C.
The CLI drains requests and releases application services. To own the signal and
exit policy yourself, run `node dist/src/server.js` instead. See `src/server.ts`.
