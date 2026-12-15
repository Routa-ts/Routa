import type { reservedContext } from "@routa-ts/contract-rules";

/**
 * The compiler message for each context key Routa reserves. The keys come from the shared reserved
 * context map, so a key added there fails this type until it has a message.
 */
type ReservedContextMessages = ForEachReservedKey<{
	env: "ctx.env is reserved for the application environment. Rename this context key.";
	services: "ctx.services is reserved for injected services. Rename this context key.";
	signal: "ctx.signal is reserved for cooperative cancellation. Rename this context key.";
	requestId: "ctx.requestId is reserved for the request identity Routa generates. Rename this context key.";
	correlationId: "ctx.correlationId is reserved for the correlation ID Routa accepts. Rename this context key.";
	logger: "ctx.logger is reserved for the request logger. Rename this context key.";
}>;

type ForEachReservedKey<T extends Record<keyof typeof reservedContext, string>> = T;

/**
 * The context keys Routa reserves, each typed so the property name carries the message.
 */
export type ReservedContextKeys = {
	readonly [K in keyof typeof reservedContext]: {
		readonly [M in ReservedContextMessages[K]]: never;
	};
};

/**
 * Fails a `provides` declaration or `next()` payload that names a key Routa reserves; adds nothing
 * otherwise. A widened record names no key, so Routa rejects it at runtime instead, unless it also
 * declares a reserved key, as `ctx` itself does where no context keys are registered.
 */
type ReservedKeysOf<T> = 0 extends 1 & T
	? never
	: T extends unknown
		? string extends keyof T
			? DeclaredReservedKeys<T>
			: SuppliedReservedKeys<T>
		: never;

export type ReservedContextChecks<TCtx> = [ReservedKeysOf<TCtx>] extends [never]
	? unknown
	: { readonly [K in ReservedKeysOf<TCtx>]: ReservedContextKeys[K] };

/**
 * A required property is present even when its value is null or undefined.
 * An optional absent key such as `requestId?: never` makes no claim.
 */
type SuppliedReservedKeys<TCtx> = {
	[K in keyof TCtx & keyof ReservedContextKeys]: {} extends Pick<TCtx, K>
		? [Exclude<TCtx[K], undefined>] extends [never]
			? never
			: K
		: K;
}[keyof TCtx & keyof ReservedContextKeys];

/**
 * The reserved keys a type declares as required properties, which an index signature cannot. An
 * optional reserved key next to an index signature cannot be told apart from the signature, so
 * Routa rejects it at runtime instead.
 */
type DeclaredReservedKeys<TCtx> = {
	[K in keyof ReservedContextKeys]: TCtx extends { readonly [P in K]: unknown } ? K : never;
}[keyof ReservedContextKeys];

// Check each route before combining keys. An any-valued sibling must not erase a known key.
type RouteKeys<R> = R extends { createContext?: () => infer C }
	? ReservedKeysOf<Awaited<C>>
	: never;
export type SignalCheck<R> =
	"signal" extends RouteKeys<R> ? { createContext: ReservedContextKeys["signal"] } : unknown;
