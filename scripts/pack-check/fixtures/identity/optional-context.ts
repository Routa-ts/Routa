import { createMiddleware } from "@routa-ts/core";

declare const optional: { tenant: string } | undefined;
createMiddleware({ run: ({ next }) => next(undefined) });
createMiddleware({ run: ({ next }) => next(optional) });

interface Payload {
	tenant: string;
	signal?: undefined;
}
declare const payload: Payload;
createMiddleware({
	// @ts-expect-error Exact optional properties allow this key to be present.
	run: ({ next }) => next(payload),
});
declare const absent: { tenant: string; signal?: never };
createMiddleware({ run: ({ next }) => next(absent) });
