import { createMiddleware } from "@routa-ts/core";

declare const optional: { tenant: string } | undefined;
createMiddleware({ run: ({ next }) => next(undefined) });
createMiddleware({ run: ({ next }) => next(optional) });
