import { authorizationProblem as forbidden } from "@routa-ts/contract-rules";
import type {
	requestErrorCodes,
	requestErrorStages,
	reservedResponseHeaders,
} from "@routa-ts/contract-rules";
import { z } from "zod";
import type {
	AuthenticatedAuthContext,
	AuthenticationChecks,
	AuthenticationConfig,
} from "./authentication.js";
import type { ReservedContextChecks, ReservedContextKeys } from "./context-checks.js";
import type { RoutaLogger } from "./logger.js";
import { contractViolation } from "./request-errors.js";
import { defineCookie } from "./response-cookies.js";

export type {
	CreateLoggerOptions,
	RoutaLogData,
	RoutaLogEvent,
	RoutaLogger,
	RoutaLogLevel,
	RoutaLogLevelWithSilent,
	RoutaLogSink,
} from "./logger.js";
export { createLogger } from "./logger.js";
export type {
	AnonymousAuthContext,
	AuthContext,
	AuthenticatedAuthContext,
	AuthenticationConfig,
	AuthenticationResult,
	Authenticator,
	AuthenticatorContext,
	ApiKeyOptions,
	ApiKeyScheme,
	BearerOptions,
	BearerScheme,
	CredentialChallenge,
	CredentialScheme,
	CustomChallenge,
	CustomExtraction,
	CustomOpenApi,
	CustomOptions,
	CustomScheme,
	CustomTransport,
	ExtractedCredential,
	Principal,
	PrincipalOf,
	PrincipalSchema,
	RequireAuthMiddleware,
	RequireAuthOptions,
	SessionCookieOptions,
	SessionCookieScheme,
} from "./authentication.js";
export { apiKey, bearer, custom, requireAuth, sessionCookie } from "./authentication.js";

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete" | "head";

export type SchemaInput<TSchema> = TSchema extends z.ZodTypeAny ? z.input<TSchema> : never;
export type SchemaOutput<TSchema> = TSchema extends z.ZodTypeAny ? z.output<TSchema> : never;

export type RouteInput = {
	params?: z.ZodTypeAny;
	query?: z.ZodTypeAny;
	headers?: z.ZodTypeAny;
	cookies?: z.ZodTypeAny;
	body?: z.ZodTypeAny;
};

export type CookieSameSite = "strict" | "lax" | "none";

/**
 * The static declaration behind a cookie handle. Every attribute is a contract fact that
 * `routa check` and OpenAPI read from source, so write each one as a literal.
 *
 * `expires` is an ISO 8601 date-time string such as `"2030-01-01T00:00:00Z"`.
 */
export type CookieConfig = {
	name: string;
	/** Validates the cookie value: a string, number, or boolean schema that does not change values. */
	schema: z.ZodTypeAny;
	httpOnly: boolean;
	secure: boolean;
	sameSite: CookieSameSite;
	path: string;
	domain?: string;
	maxAge?: number;
	expires?: string;
	partitioned?: boolean;
};

/** A pure description of one cookie change. Only Routa turns it into a `Set-Cookie` field. */
export type CookieEffect<THandle = AnyCookie> = {
	readonly kind: "set" | "clear";
	readonly cookie: THandle;
	readonly value?: unknown;
};

/** A declared cookie whose `set` and `clear` return effects bound to this handle. */
export type CookieHandle<TConfig extends CookieConfig> = Readonly<TConfig> & {
	set(value: SchemaOutput<TConfig["schema"]>): CookieEffect<CookieHandle<TConfig>>;
	clear(): CookieEffect<CookieHandle<TConfig>>;
};

/** Any cookie handle, whatever its name, value type, or attributes. */
export type AnyCookie = Readonly<CookieConfig> & {
	set(value: never): CookieEffect<any>;
	clear(): CookieEffect<any>;
};

/**
 * A cookie an outcome must always set or clear. List a bare handle in `cookies` to make it
 * optional, and `{ handle, required: true }` to require an effect for it. Write the entry as a
 * literal, because `routa check` reads it from source.
 */
export type RequiredCookie<THandle extends AnyCookie = AnyCookie> = {
	readonly handle: THandle;
	readonly required: true;
};

/**
 * A named outcome: its HTTP status, an optional description, an optional JSON body schema,
 * optional response headers, and optional cookie handles.
 *
 * An outcome without `schema` is intentionally bodyless. `headers` is a Zod object keyed by
 * lowercase header names whose values are strings, numbers, or booleans. `cookies` lists the
 * handles the outcome may set or clear, each bare (optional) or as a {@link RequiredCookie}.
 */
export type RouteOutcome = {
	status: number;
	description?: string;
	schema?: z.ZodTypeAny;
	headers?: z.ZodObject<any, any>;
	cookies?: readonly (AnyCookie | RequiredCookie)[];
};

export type RouteResponses = Record<string, RouteOutcome>;
export type ExternalApiUrl = `http://${string}` | `https://${string}`;
export type ResponseValidation = "development" | "always";
export type RegisteredRoutePath = keyof RegisteredRouteCtxByPath & `/${string}`;
export type RouteDeprecationReplacement = RegisteredRoutePath | ExternalApiUrl;
export type RouteDeprecation = {
	sunset?: string;
	replacement?: RouteDeprecationReplacement;
};
export type MiddlewareRejectsSpec = RouteResponses;

type MaybePromise<T> = T | Promise<T>;

/**
 * The type of `data` on a schema-less outcome. It requires a property whose type is `never`, so no
 * value can satisfy it, and the property name carries the compiler message: the message is a missing
 * key, never a value that `data` could hold.
 */
type ForbiddenData<TName extends string> = {
	readonly [K in `Outcome ${TName} declares no schema, so it cannot return data.`]: never;
};

/** The type of `headers` on an outcome that declares none; see {@link ForbiddenData}. */
type HeadersNotDeclared<TName extends string> = {
	readonly [K in `Outcome ${TName} declares no headers, so it cannot return headers.`]: never;
};

/** The type of `cookies` on an outcome that declares none; see {@link ForbiddenData}. */
type CookiesNotDeclared<TName extends string> = {
	readonly [K in `Outcome ${TName} declares no cookies, so it cannot return cookies.`]: never;
};

/** The handle behind a `cookies` entry, whether it is bare or required. */
type DeclaredCookieHandle<TEntry> = TEntry extends { readonly handle: infer THandle }
	? THandle
	: TEntry;

/** The handles a `cookies` declaration marks required. */
type RequiredCookieHandle<TEntry> = TEntry extends {
	readonly handle: infer THandle;
	readonly required: true;
}
	? THandle
	: never;

/** One effect type per handle, so a union of handles needs an effect for each of them. */
type EffectOf<THandle> = THandle extends unknown ? CookieEffect<THandle> : never;

/**
 * Requires the effects array to hold an effect for every required handle. `includes` is a
 * function-typed property, so its parameter is checked contravariantly: the array's element type
 * must accept an effect for each required handle. An empty array or a missing handle fails.
 */
type IncludesEffects<TRequired> = {
	readonly includes: (effect: EffectOf<TRequired>, fromIndex?: number) => boolean;
};

/**
 * The `cookies` result field: effects for the declared handles. It is required, with an effect for
 * each required handle, when any declared handle is required; optional otherwise; and forbidden when
 * none are declared.
 */
type OutcomeCookies<TName extends string, TOutcome> = TOutcome extends {
	readonly cookies: infer TEntries extends readonly unknown[];
}
	? [RequiredCookieHandle<TEntries[number]>] extends [never]
		? { readonly cookies?: readonly EffectOf<DeclaredCookieHandle<TEntries[number]>>[] }
		: {
				readonly cookies: readonly EffectOf<DeclaredCookieHandle<TEntries[number]>>[]
					& IncludesEffects<RequiredCookieHandle<TEntries[number]>>;
			}
	: { readonly cookies?: CookiesNotDeclared<TName> };

/** The `headers` result field: required when any declared header is required, forbidden when none are declared. */
type OutcomeHeaders<TName extends string, TOutcome> = TOutcome extends {
	readonly headers: infer THeaders extends z.ZodTypeAny;
}
	? {} extends SchemaOutput<THeaders>
		? { readonly headers?: SchemaOutput<THeaders> }
		: { readonly headers: SchemaOutput<THeaders> }
	: { readonly headers?: HeadersNotDeclared<TName> };

/**
 * The handler result for one outcome: body outcomes require `data`, schema-less outcomes forbid it.
 * An explicit `data: undefined` is accepted and means no data, because TypeScript cannot tell it
 * from an omitted property unless `exactOptionalPropertyTypes` is on. `headers` follows the same
 * rule: required or optional from the declared headers, and forbidden when none are declared.
 * `cookies` lists effects for the declared handles. A bare handle may be left out, a required one
 * (`{ handle, required: true }`) needs an effect, and the field is forbidden when none are declared.
 */
export type OutcomeResult<TName extends string, TOutcome> = (TOutcome extends {
	readonly schema: infer TSchema extends z.ZodTypeAny;
}
	? { readonly type: TName; readonly data: SchemaOutput<TSchema> }
	: { readonly type: TName; readonly data?: ForbiddenData<TName> })
	& OutcomeHeaders<TName, TOutcome>
	& OutcomeCookies<TName, TOutcome>;

/** `true` when any member of a union of booleans is `true`. */
type AnyTrue<T> = true extends T ? true : false;

/**
 * Whether a response schema, or anything nested in it, rewrites a value by a wrapper TypeScript can see:
 * transforms, codecs, defaults, and catches. Nesting beyond eight levels is not inspected.
 */
type ChangesValue<TSchema, TDepth extends unknown[] = []> = TDepth["length"] extends 8
	? false
	: TSchema extends
				| z.ZodTransform
				| z.ZodCodec<any, any>
				| z.ZodDefault<any>
				| z.ZodPrefault<any>
				| z.ZodCatch<any>
		? true
		: TSchema extends z.ZodPipe<infer TIn, infer TOut>
			? AnyTrue<ChangesValue<TIn, [...TDepth, 0]> | ChangesValue<TOut, [...TDepth, 0]>>
			: TSchema extends z.ZodObject<infer TShape, any>
				? AnyTrue<{ [K in keyof TShape]: ChangesValue<TShape[K], [...TDepth, 0]> }[keyof TShape]>
				: TSchema extends z.ZodArray<infer TElement>
					? ChangesValue<TElement, [...TDepth, 0]>
					: TSchema extends z.ZodOptional<infer TInner>
						? ChangesValue<TInner, [...TDepth, 0]>
						: TSchema extends z.ZodNullable<infer TInner>
							? ChangesValue<TInner, [...TDepth, 0]>
							: TSchema extends z.ZodReadonly<infer TInner>
								? ChangesValue<TInner, [...TDepth, 0]>
								: TSchema extends z.ZodUnion<infer TOptions>
									? AnyTrue<ChangesValue<TOptions[number], [...TDepth, 0]>>
									: TSchema extends z.ZodIntersection<infer TLeft, infer TRight>
										? AnyTrue<
												ChangesValue<TLeft, [...TDepth, 0]> | ChangesValue<TRight, [...TDepth, 0]>
											>
										: TSchema extends z.ZodRecord<any, infer TValue>
											? ChangesValue<TValue, [...TDepth, 0]>
											: TSchema extends z.ZodTuple<infer TItems>
												? AnyTrue<ChangesValue<TItems[number], [...TDepth, 0]>>
												: false;

/** Whether a schema parses to the same type it accepts. */
type SameValueType<TSchema extends z.ZodTypeAny> = [z.input<TSchema>] extends [z.output<TSchema>]
	? [z.output<TSchema>] extends [z.input<TSchema>]
		? true
		: false
	: false;

/** A message under `TKey` when a schema changes values, else `unknown`, which adds no constraint. */
type SchemaProblem<TSchema, TKey extends string> = TSchema extends z.ZodTypeAny
	? SameValueType<TSchema> extends false
		? ValueChangeMessage<TKey>
		: ChangesValue<TSchema> extends false
			? unknown
			: ValueChangeMessage<TKey>
	: unknown;

type ValueChangeMessage<TKey extends string> = {
	[
		K in TKey
	]: "Response schemas describe wire-ready JSON and must not change values. Remove transforms, pipes, defaults, catches, and coercion, and return the final value from the handler.";
};

/** Header names Routa owns on every response. */
type ReservedHeaderName = (typeof reservedResponseHeaders)[number];

type HeaderNameProblem<TName extends string> = TName extends ReservedHeaderName
	? `Header "${TName}" is reserved: Routa owns it, so an outcome cannot declare it.`
	: TName extends Lowercase<TName>
		? never
		: `Header "${TName}" must be declared in lowercase ("${Lowercase<TName>}").`;

type HeaderValueProblem<TName extends string, TSchema> = TSchema extends z.ZodTypeAny
	? [Exclude<z.output<TSchema>, undefined>] extends [string | number | boolean]
		? never
		: `Header "${TName}" must be a string, number, or boolean schema (or a literal or enum of them).`
	: never;

type HeaderEntryProblem<TName, TSchema> = TName extends string
	? HeaderNameProblem<TName> | HeaderValueProblem<TName, TSchema>
	: never;

type HeadersProblem<THeaders> =
	THeaders extends z.ZodObject<infer TShape, any>
		? [{ [K in keyof TShape]: HeaderEntryProblem<K, TShape[K]> }[keyof TShape]] extends [never]
			? SchemaProblem<THeaders, "headers">
			: { headers: { [K in keyof TShape]: HeaderEntryProblem<K, TShape[K]> }[keyof TShape] }
		: unknown;

type CookieValueProblem<TSchema> = TSchema extends z.ZodTypeAny
	? unknown extends z.output<TSchema>
		? {
				schema: "A cookie value must be a string, number, or boolean schema (or a literal or enum of them).";
			}
		: [z.output<TSchema>] extends [string | number | boolean]
			? unknown
			: {
					schema: "A cookie value must be a string, number, or boolean schema (or a literal or enum of them).";
				}
	: unknown;

/** A rule violation. The property name carries the message, so it reads as a missing key. */
type CookieRuleProblem<TMessage extends string> = { readonly [K in TMessage]: never };

/** Cookie rules TypeScript can know from one declaration; `routa check` and registration repeat them. */
type CookieRules<TConfig extends CookieConfig> = ([TConfig["sameSite"]] extends ["none"]
	? TConfig extends { readonly secure: true }
		? unknown
		: CookieRuleProblem<"SameSite=None requires secure: true.">
	: unknown)
	& (TConfig extends { readonly partitioned: true }
		? TConfig extends { readonly secure: true }
			? unknown
			: CookieRuleProblem<"Partitioned cookies require secure: true.">
		: unknown)
	& (Lowercase<TConfig["name"]> extends `__secure-${string}` | `__host-${string}`
		? TConfig extends { readonly secure: true }
			? unknown
			: CookieRuleProblem<"Cookies with a __Secure- or __Host- prefix require secure: true.">
		: unknown)
	& (Lowercase<TConfig["name"]> extends `__host-${string}`
		? (TConfig extends { readonly path: "/" }
				? unknown
				: CookieRuleProblem<'Cookies with a __Host- prefix require path: "/".'>)
				& (TConfig extends { readonly domain: string }
					? CookieRuleProblem<"Cookies with a __Host- prefix cannot declare a domain.">
					: unknown)
		: unknown)
	& SchemaProblem<TConfig["schema"], "schema">
	& CookieValueProblem<TConfig["schema"]>;

type StatusProblem<TStatus, TOutcome> = number extends TStatus
	? {
			status: "The status must be a number literal such as 404. Declare a shared outcome with as const, or as const satisfies RouteOutcome; a RouteOutcome type annotation widens the status to number.";
		}
	: TStatus extends number
		? `${TStatus}` extends `1${string}`
			? {
					status: "Informational (1xx) statuses cannot be terminal route outcomes. Use a final status from 200 to 599.";
				}
			: TStatus extends 204 | 205 | 304
				? TOutcome extends { readonly schema: unknown }
					? {
							schema: `Status ${TStatus} responses have no body, so the outcome cannot declare a schema.`;
						}
					: unknown
				: unknown
		: unknown;

type OutcomeChecks<TOutcome> = StatusProblem<
	TOutcome extends { readonly status: infer TStatus } ? TStatus : never,
	TOutcome
>
	& (TOutcome extends { readonly schema: infer TSchema }
		? SchemaProblem<TSchema, "schema">
		: unknown)
	& (TOutcome extends { readonly headers: infer THeaders } ? HeadersProblem<THeaders> : unknown);

/** Compile-time checks for declared outcomes; valid outcomes add no constraint. */
export type ResponseChecks<TResponses extends RouteResponses> = {
	readonly [K in keyof TResponses]: OutcomeChecks<TResponses[K]>;
};

/** The reject names a route's own `middleware` declares; middleware from `middleware.ts` files is not visible here. */
type MiddlewareRejectNames<TMiddleware> = TMiddleware extends readonly (infer TItem)[]
	? TItem extends { readonly rejects?: infer TRejects }
		? string extends keyof NonNullable<TRejects>
			? never
			: keyof NonNullable<TRejects>
		: never
	: never;

/**
 * Fails a route outcome named like a reject of the route's own middleware: the handler result names
 * its outcome, so the names must be distinct. `routa check` and registration cover every middleware.
 */
type OutcomeNameChecks<TResponses, TMiddleware> = {
	readonly [K in keyof TResponses & MiddlewareRejectNames<TMiddleware> & string]: {
		readonly [
			M in `Outcome "${K}" is also a reject of this route's middleware. Give each outcome its own name.`
		]: never;
	};
};

export type RoutaResult<TResponses extends RouteResponses> = {
	[K in keyof TResponses & string]: OutcomeResult<K, TResponses[K]>;
}[keyof TResponses & string];

export type RouteRunResult<TResponses extends RouteResponses> = RoutaResult<TResponses>;

/** The trailing builder argument for declared headers: required, optional, or absent. */
type BuilderHeaderArgs<TOutcome> = TOutcome extends {
	readonly headers: infer THeaders extends z.ZodTypeAny;
}
	? {} extends SchemaOutput<THeaders>
		? [headers?: SchemaOutput<THeaders>]
		: [headers: SchemaOutput<THeaders>]
	: [];

/** The outcome names that declare a required cookie, which builders cannot supply. */
type OutcomesWithRequiredCookies<TResponses extends RouteResponses> = {
	[K in keyof TResponses & string]: TResponses[K] extends {
		readonly cookies: infer TEntries extends readonly unknown[];
	}
		? [RequiredCookieHandle<TEntries[number]>] extends [never]
			? never
			: K
		: never;
}[keyof TResponses & string];

/**
 * Pure result builders keyed by the route's declared outcome names. A body outcome takes its data,
 * then its headers when it declares any; a bodyless outcome takes only its headers. An outcome with
 * a required cookie has no builder: return the result object so the cookie effect can be set.
 */
export type ResponseBuilders<TResponses extends RouteResponses> = {
	readonly [
		K in Exclude<keyof TResponses & string, OutcomesWithRequiredCookies<TResponses>>
	]: TResponses[K] extends {
		readonly schema: infer TSchema extends z.ZodTypeAny;
	}
		? (
				data: SchemaOutput<TSchema>,
				...headers: BuilderHeaderArgs<TResponses[K]>
			) => Extract<OutcomeResult<K, TResponses[K]>, { readonly data: unknown }>
		: (...headers: BuilderHeaderArgs<TResponses[K]>) => OutcomeResult<K, TResponses[K]>;
};

export type MiddlewareRejectResult<TRejects extends MiddlewareRejectsSpec> =
	keyof TRejects extends never ? never : RoutaResult<TRejects>;

export type MiddlewareProvidesSpec = Record<string, z.ZodTypeAny>;
export type MiddlewareOpenApi = {
	security?: readonly Record<string, readonly string[]>[];
	permissions?: readonly string[];
};

export type MiddlewareProvidesKeys<TProvides extends MiddlewareProvidesSpec> = keyof TProvides
	& string;

export type MiddlewareProvidedCtx<TProvides extends MiddlewareProvidesSpec> = {
	[K in keyof TProvides]: SchemaOutput<TProvides[K]>;
};

/** Its only member names the fix, so TypeScript's error for a changed value says what to do. */
declare class SelectedOutcome {
	private readonly "Return the value next() resolved to, unchanged.": never;
}

/**
 * What `next()` resolves to: the outcome the rest of the chain selected. It is opaque, so a
 * continuing middleware can only return it unchanged. It cannot read, copy, or add headers or
 * cookies to it, and Routa fails a middleware that returns anything else after calling `next()`.
 */
export type MiddlewareContinuation = SelectedOutcome;

/**
 * Continues the chain. Middleware without `provides` may pass any object, which Routa ignores,
 * except one claiming a key Routa reserves.
 */
export type MiddlewareNext<TProvides extends MiddlewareProvidesSpec> = keyof TProvides extends never
	? <TCtx extends object>(
			...args: [ctx?: TCtx | undefined] & [ctx?: ReservedContextChecks<TCtx> | undefined]
		) => Promise<MiddlewareContinuation>
	: <Args extends [object]>(
			...args: [
				ctx: MiddlewareProvidedCtx<TProvides>
					& Partial<ReservedContextKeys>
					& ReservedContextChecks<Args[0]>,
			]
				& ContextualPayload<Args, MiddlewareProvidedCtx<TProvides>>
		) => Promise<MiddlewareContinuation>;

// Infer the whole argument before checking reserved keys, including keys present in
// just one union member. Contextually type valid literals by the schema so TypeScript
// still checks excess properties without rejecting named objects or spreads.
type ContextualPayload<Args extends [object], Shape> = {
	[K in keyof Args]: Args[K] extends Shape ? Shape : Args[K];
};

/**
 * The request's identity, which middleware, services factories, and handlers all receive.
 *
 * `requestId` is the UUID Routa generated for this request and sends in `x-request-id`; an
 * incoming header never replaces it. `correlationId` is the caller's correlation ID, present only
 * when `correlation` is configured and the request sent one valid value. It is not authentication.
 */
export type RequestIdentityContext = {
	readonly requestId: string;
	// Always present at runtime, as `undefined` when no correlation ID was accepted.
	readonly correlationId?: string | undefined;
};

type RequestContext = RequestIdentityContext & { readonly signal: AbortSignal };

type MiddlewareAuth = RegisteredCtxByKey extends { auth: infer TAuth }
	? Extract<TAuth, { status: "authenticated" }>
	: AuthenticatedAuthContext;

export type MiddlewareRunArgs<
	TRequires extends readonly RegisteredCtxKey[],
	TProvides extends MiddlewareProvidesSpec,
	TInput extends RouteInput | undefined,
	TServices extends object | undefined = undefined,
	TPrincipal extends true | undefined = true | undefined,
> = {
	input: InferInput<TInput>;
	ctx: RequiredMiddlewareCtx<TRequires>
		& (TPrincipal extends true ? { readonly auth: MiddlewareAuth } : unknown)
		& EnvironmentContext
		& MiddlewareServicesCtx<TServices>
		& RequestContext & { readonly logger: RoutaLogger };
	next: MiddlewareNext<TProvides>;
};

/** Middleware declared with a requirement interface sees exactly that interface as `ctx.services`. */
type MiddlewareServicesCtx<TServices> = TServices extends object
	? { readonly services: Readonly<TServices> }
	: unknown;

export type MiddlewareRun<
	TRequires extends readonly RegisteredCtxKey[],
	TProvides extends MiddlewareProvidesSpec,
	TRejects extends MiddlewareRejectsSpec,
	TInput extends RouteInput | undefined,
	TServices extends object | undefined = undefined,
	TPrincipal extends true | undefined = true | undefined,
> = (
	args: MiddlewareRunArgs<TRequires, TProvides, TInput, TServices, TPrincipal>,
) => MaybePromise<MiddlewareRejectResult<NoInfer<TRejects>> | MiddlewareContinuation>;

/** The type of `requiresServices` in a middleware declared without a requirement interface. */
type UntypedServiceRequirements = {
	readonly "Declare service requirements with createMiddleware<Requirements>()({ requiresServices, ... }).": never;
};

type ServiceNames<TServices> = TServices extends object
	? readonly (keyof TServices & string)[]
	: UntypedServiceRequirements;

export type MiddlewareContract<
	TRequires extends readonly RegisteredCtxKey[] = readonly RegisteredCtxKey[],
	TProvides extends MiddlewareProvidesSpec = Record<never, never>,
	TRejects extends MiddlewareRejectsSpec = Record<never, never>,
	TInput extends RouteInput | undefined = RouteInput | undefined,
	TServices extends object | undefined = undefined,
	TPrincipal extends true | undefined = true | undefined,
> = {
	requiresPrincipal?: TPrincipal;
	requires?: TRequires;
	/**
	 * The services the middleware needs, which Routa checks are available wherever it runs. Only
	 * the helper `createMiddleware<Requirements>()` declares them, and they must list exactly the
	 * requirement interface's names.
	 */
	requiresServices?: ServiceNames<TServices>;
	provides?: TProvides;
	rejects?: TRejects;
	input?: TInput;
	openapi?: MiddlewareOpenApi;
	run?: MiddlewareRun<TRequires, TProvides, TRejects, TInput, TServices, TPrincipal>;
};

export type AnyMiddlewareContract = Omit<MiddlewareContract<any, any, any, any, any>, "run"> & {
	run?: (args: any) => unknown;
};

type RegisteredCtxByKey = Register extends {
	ctxByKey: infer TCtxByKey;
}
	? TCtxByKey extends Record<string, unknown>
		? TCtxByKey
		: Record<string, unknown>
	: Record<string, unknown>;

/** Context Routa gives every middleware, which `requires` may name without a provider. */
type FrameworkCtxByKey = {
	readonly signal: AbortSignal;
	readonly requestId: string;
	readonly correlationId: string | undefined;
	readonly logger: RoutaLogger;
};

type RegisteredCtxKey = keyof RegisteredCtxByKey | keyof FrameworkCtxByKey;

type RequiredMiddlewareCtx<TRequires extends readonly string[]> = {
	[K in Exclude<TRequires[number], "signal">]: K extends keyof FrameworkCtxByKey
		? FrameworkCtxByKey[K]
		: K extends keyof RegisteredCtxByKey
			? RegisteredCtxByKey[K]
			: unknown;
};

export type MiddlewareProvides<TMiddleware extends readonly AnyMiddlewareContract[]> =
	TMiddleware[number] extends MiddlewareContract<any, infer TProvides, any, any, any>
		? MiddlewareProvidesKeys<TProvides>
		: never;

type UnionToIntersection<T> = (T extends unknown ? (value: T) => void : never) extends (
	value: infer TResult,
) => void
	? TResult
	: never;

export type InferMiddlewareCtx<TMiddleware extends readonly AnyMiddlewareContract[]> =
	UnionToIntersection<
		TMiddleware[number] extends MiddlewareContract<any, infer TProvides, any, any, any>
			? MiddlewareProvidedCtx<TProvides>
			: unknown
	>;

/**
 * Parsed route input after Zod validation.
 *
 * Each field uses {@link SchemaOutput} (Zod's output / parsed type), not
 * {@link SchemaInput}, because handlers and middleware receive validated values.
 */
export type InferInput<TInput extends RouteInput | undefined> = {
	[K in keyof NonNullable<TInput>]: SchemaOutput<NonNullable<TInput>[K]>;
};

export type InferResponse<TResponses extends RouteResponses> = RouteRunResult<TResponses>;

/**
 * Framework-owned values available to every route handler.
 *
 * `logger` is always present: the configured logger's request logger, whose events carry
 * `requestId` and `correlationId`. When logging is disabled in Routa configuration, it is a no-op
 * logger so handlers do not need configuration-dependent guards. `requestId` and `correlationId`
 * are described by {@link RequestIdentityContext}.
 * `services` exists only when `src/routa.ts` configures application services. Its type is the
 * service contract `routa generate` read from source, not the factory's implementations.
 */
type EnvironmentContext = Register extends { environment: infer E }
	? { readonly env: Readonly<E> }
	: unknown;
export type RoutaRouteContext = EnvironmentContext
	& RequestContext
	& (Register extends { applicationServices: infer TServices }
		? { readonly logger: RoutaLogger; readonly services: Readonly<TServices> }
		: { readonly logger: RoutaLogger });

/**
 * The framework-owned values a handler receives. A route whose generated context declares
 * `services` combines its route-file and method services with the application's, so that
 * declaration replaces the application-only mapping.
 */
type HandlerFrameworkContext<TCtx> = TCtx extends { readonly services: infer TServices }
	? EnvironmentContext
			& RequestContext & {
				readonly logger: RoutaLogger;
				readonly services: TServices;
			}
	: RoutaRouteContext;

export type RouteHandlerArgs<
	TInput extends RouteInput | undefined,
	TCtx,
	TResponses extends RouteResponses = RouteResponses,
> = {
	input: InferInput<TInput>;
	ctx: Omit<TCtx, keyof RoutaRouteContext> & HandlerFrameworkContext<TCtx>;
	response: ResponseBuilders<TResponses>;
};

export type RouteRun<
	TInput extends RouteInput | undefined,
	TResponses extends RouteResponses,
	TCtx,
> = (
	args: RouteHandlerArgs<TInput, TCtx, NoInfer<TResponses>>,
) => MaybePromise<RouteRunResult<NoInfer<TResponses>>>;

export type RouteContract<
	TInput extends RouteInput | undefined,
	TResponses extends RouteResponses,
	TCtx,
	TMiddleware extends readonly AnyMiddlewareContract[] = readonly AnyMiddlewareContract[],
	TFactoryCtx = Record<string, unknown>,
> = {
	input?: TInput;
	responses: TResponses;
	middleware?: TMiddleware;
	/**
	 * The method's services, declared with {@link defineServices}. The factory runs once per
	 * request to this method, after the route file's middleware and before the method's.
	 */
	services?: RequestServicesFactory<object, TFactoryCtx>;
	deprecation?: RouteDeprecation;
	run: RouteRun<TInput, TResponses, TCtx>;
};

export type AnyRouteContract = {
	input?: RouteInput;
	responses: RouteResponses;
	middleware?: readonly AnyMiddlewareContract[];
	services?: (context: any) => unknown;
	deprecation?: RouteDeprecation;
	run: (args: any) => unknown;
};

export type ContextualRouteContract<TCtx, TFactoryCtx = Record<string, unknown>> = RouteContract<
	any,
	any,
	TCtx,
	readonly AnyMiddlewareContract[],
	TFactoryCtx
>;

/**
 * A route file's configuration. `TFactoryCtxByScope` holds the context each services factory
 * receives: `routeFile` for the route file's, and each method's name for that method's.
 */
export type RouteRootConfigForCtx<
	TCtxByMethod extends Partial<Record<HttpMethod, unknown>>,
	TFactoryCtxByScope = {},
> = {
	middleware?: readonly AnyMiddlewareContract[];
	/**
	 * The route file's services, declared with {@link defineServices}. The factory runs once per
	 * request to any of the file's methods, after filesystem middleware and before the file's own.
	 */
	services?: RequestServicesFactory<object, FactoryCtx<TFactoryCtxByScope, "routeFile">>;
} & {
	[K in HttpMethod]?: ContextualRouteContract<
		CtxForMethod<TCtxByMethod, K>,
		FactoryCtx<TFactoryCtxByScope, K>
	>;
};

/** The context a scope's services factory receives, as `routa generate` wrote it. */
type FactoryCtx<TFactoryCtxByScope, TScope extends string> = TScope extends keyof TFactoryCtxByScope
	? TFactoryCtxByScope[TScope]
	: Record<string, unknown>;

type NoExtraRouteKeys<TConfig> = Record<
	Exclude<keyof TConfig, HttpMethod | "middleware" | "services">,
	never
>;

type MethodOutcomeProblem<TMethod, TOutcome> = TMethod extends "head"
	? TOutcome extends { readonly schema: unknown }
		? { schema: "HEAD responses have no body, so a HEAD outcome cannot declare a schema." }
		: unknown
	: TMethod extends "get"
		? unknown
		: TOutcome extends { readonly status: 304 }
			? { status: "Status 304 is valid only for GET and HEAD routes." }
			: unknown;

/** Compile-time checks that depend on the HTTP method a route is registered under. */
type MethodRules<TConfig> = {
	readonly [K in keyof TConfig & HttpMethod]: TConfig[K] extends {
		readonly responses: infer TResponses;
	}
		? {
				readonly responses: {
					readonly [N in keyof TResponses]: MethodOutcomeProblem<K, TResponses[N]>;
				};
			}
		: unknown;
};

type CtxForMethod<TCtxByMethod, TMethod extends HttpMethod> = TMethod extends keyof TCtxByMethod
	? TCtxByMethod[TMethod]
	: unknown;

// Augmented by generated .routa/routes.gen.ts files.
export interface Register {}

type RegisteredFactoryCtxByPath = Register extends {
	factoryCtxByPath: infer TFactoryCtxByPath;
}
	? TFactoryCtxByPath
	: {};

type RegisteredRouteCtxByPath = Register extends {
	routeCtxByPath: infer TRouteCtxByPath;
}
	? TRouteCtxByPath extends Record<string, Partial<Record<HttpMethod, unknown>>>
		? TRouteCtxByPath
		: Record<string, Partial<Record<HttpMethod, unknown>>>
	: Record<string, Partial<Record<HttpMethod, unknown>>>;

/**
 * Registers a callback that releases a resource the factory acquired. Routa awaits callbacks one
 * at a time, in reverse registration order, and attempts every one even when an earlier one fails.
 */
export type OnCleanup = (callback: () => unknown) => void;

/** What an application services factory receives. */
export type ApplicationServicesContext = EnvironmentContext & {
	/** The configured Routa logger, or a no-op logger when logging is disabled. */
	readonly logger: RoutaLogger;
	readonly onCleanup: OnCleanup;
};

/**
 * Builds one application instance's services. It runs once, before the application accepts
 * requests, and returns exactly the services its contract names.
 */
export type ApplicationServicesFactory<TServices extends object = object> = (
	context: ApplicationServicesContext,
) => MaybePromise<TServices>;

/**
 * What a route-file or method services factory receives. `ctx` holds the context the middleware
 * before the factory provided, the services of earlier scopes, the request identity, and the
 * request logger. It carries no request or handler input.
 */
export type RequestServicesContext<TCtx = Record<string, unknown>> = {
	readonly ctx: EnvironmentContext
		& Readonly<Omit<TCtx, "logger" | keyof RequestContext>>
		& RequestContext & { readonly logger: RoutaLogger };
	readonly onCleanup: OnCleanup;
};

/**
 * Builds one request's route-file or method services. It runs once for each request the scope
 * applies to, and returns exactly the services its contract names.
 */
export type RequestServicesFactory<
	TServices extends object = object,
	TCtx = Record<string, unknown>,
> = (context: RequestServicesContext<TCtx>) => MaybePromise<TServices>;

/** The names a contract declares optional. */
type OptionalServiceNames<TServices> = {
	[K in keyof TServices]-?: {} extends Pick<TServices, K> ? K : never;
}[keyof TServices];

/**
 * A service contract names a fixed set of required services, so `routa generate` can read the
 * names and Routa can check that a factory returns exactly them.
 */
type ServiceContractRules<TServices> = string extends keyof TServices
	? {
			readonly "A service contract names each service. Remove the index signature.": never;
		}
	: {
			readonly [
				K in OptionalServiceNames<TServices>
			]: `Service "${K & string}" is optional. A service contract lists required services only.`;
		};

/**
 * Whether Routa reads a caller's correlation ID, and from which request header. `true` reads
 * `x-correlation-id`; `{ header }` names another header, compared case-insensitively. Routa accepts
 * one value of 1 to 128 ASCII letters, digits, `.`, `_`, or `-`, exposes it as `ctx.correlationId`
 * and in request logs, and echoes it in the same response header. It ignores any other value
 * without rejecting the request. Write it as a literal: generated OpenAPI documents the header.
 */
export type CorrelationConfig = boolean | { readonly header: string };

/**
 * What kind of failure Routa reports. `unexpected_failure`: application code threw, or Routa
 * failed for a reason it did not expect. `contract_violation`: application code produced a value
 * its declared contract forbids, such as response data that does not match the outcome's schema.
 * `configuration_error`: the application is configured in a way Routa cannot serve safely, such
 * as a Routa app mounted in another Routa app with `route()`.
 */
export type RequestErrorCode = (typeof requestErrorCodes)[number]["name"];

/**
 * Where in the request the failure happened: identifying the request, resolving credentials,
 * building the low-level route context, reading input, constructing request services, running
 * middleware, running the handler, or preparing the selected outcome's response.
 */
export type RequestErrorStage = (typeof requestErrorStages)[number]["name"];

/** What Routa knows about a failed request. It holds no error text and no request data. */
export type RequestErrorDiagnostic = Readonly<{
	code: RequestErrorCode;
	stage: RequestErrorStage;
	requestId: string;
	/** Present only when Routa accepted a correlation ID for the request. */
	correlationId?: string;
	/** The request method, or `_OTHER` for a nonstandard one. */
	method: string;
	/** The matched route pattern, such as `/orders/:id`. */
	route: string;
	/** The status of the response Routa already chose. */
	status: number;
}>;

/**
 * Observes a request that failed unexpectedly or broke its response contract. It receives the
 * value that was thrown, unchanged, and frozen metadata. Routa has already chosen the response and
 * does not wait for the callback, so its result, a throw, or a rejection never changes the
 * response. Expected rejections and declared outcomes are not reported.
 */
export type RequestErrorReporter = (
	error: unknown,
	diagnostic: RequestErrorDiagnostic,
) => void | Promise<void>;

export type RoutaConfig = {
	readonly lifecycle?: { readonly shutdownTimeoutMs?: number };
	env?: () => MaybePromise<object>;
	host?: string;
	port?: number;
	logger?: RoutaLogger | false;
	/** Off unless set. See {@link CorrelationConfig}. */
	correlation?: CorrelationConfig;
	/**
	 * Receives the original error of each unexpected request failure or response contract
	 * violation, even with `logger: false`. See {@link RequestErrorReporter}.
	 */
	onRequestError?: RequestErrorReporter;
	lifecycleHeaders?: boolean;
	/** Defaults to `"development"`, which skips response schema parsing during `routa start`. */
	responseValidation?: ResponseValidation;
	/**
	 * The application services factory, declared with {@link defineServices} so `routa generate`
	 * can read its contract. Handlers receive its services as `ctx.services`.
	 */
	services?: ApplicationServicesFactory;
	/**
	 * Credential orchestration for every route: one principal schema and the credential schemes,
	 * keyed by name. Without it, no route has `ctx.auth` and `requireAuth` fails `routa check`.
	 */
	authentication?: AuthenticationConfig;
};

/**
 * Preserves a Routa configuration object. When it configures authentication, each scheme's
 * authenticated principal must be a valid input of the principal schema.
 *
 * @param config - The Routa configuration to use
 * @returns The provided configuration with Routa configuration typing
 */
export function createRouta<const TConfig extends RoutaConfig>(
	config: TConfig & AuthenticationChecks<NoInfer<TConfig>>,
): TConfig & Omit<RoutaConfig, "env"> {
	return config;
}

/**
 * Fixes the service contract for a services factory. Name the result and reuse it:
 * `const defineAppServices = defineServices<AppServices>();`, then
 * `services: defineAppServices(factory)` in `createRouta`, a route root, or `createRoute`.
 * Consumers see `AppServices`, not the factory's implementations.
 *
 * @returns A helper that checks a factory against the contract and returns it unchanged. The
 *   factory's argument is typed by where the helper's result is placed.
 */
export function defineServices<
	TServices extends object & ServiceContractRules<TServices> = never,
>(): ServicesHelper<TServices> {
	return (factory) => factory;
}

/**
 * Checks a services factory against one contract. `TContext` comes from where the result is
 * placed: application services receive {@link ApplicationServicesContext}, route-file and method
 * services a {@link RequestServicesContext}.
 */
export type ServicesHelper<TServices extends object> = <TContext = ApplicationServicesContext>(
	factory: (context: TContext) => MaybePromise<TServices>,
) => (context: TContext) => MaybePromise<TServices>;

/**
 * Declares a response cookie handle. `handle.set(value)` and `handle.clear()` return effects; an
 * outcome that lists the handle in `cookies` may return them, and Routa validates, encodes, and
 * sends them as `Set-Cookie` fields.
 *
 * @param config - The cookie's name, value schema, and static attributes
 * @returns A handle bound to the declaration
 * @throws {Error} When the declaration breaks a cookie rule
 */
export function createCookie<const TConfig extends CookieConfig>(
	config: TConfig & CookieRules<NoInfer<TConfig>>,
): CookieHandle<TConfig> {
	return defineCookie(config) as CookieHandle<TConfig>;
}

/**
 * Preserves a route contract with its inferred types.
 *
 * @param contract - The route contract to preserve
 * @returns The same route contract
 */
export function createRoute<
	const TInput extends RouteInput | undefined,
	const TResponses extends RouteResponses,
	const TMiddleware extends readonly AnyMiddlewareContract[] = readonly AnyMiddlewareContract[],
	TCtx = InferMiddlewareCtx<TMiddleware>,
	TFactoryCtx = Record<string, unknown>,
>(
	contract: RouteContract<TInput, TResponses, TCtx, TMiddleware, TFactoryCtx> & {
		readonly responses: ResponseChecks<NoInfer<TResponses>>
			& OutcomeNameChecks<NoInfer<TResponses>, NoInfer<TMiddleware>>;
	},
): RouteContract<TInput, NoInfer<TResponses>, TCtx, TMiddleware, TFactoryCtx> {
	return contract;
}

/**
 * Creates a route definition factory that binds route configs to an explicit
 * per-path context map.
 *
 * Prefer {@link createRouteRoot} in app code: it reads context types from the
 * generated `Register` augmentation in `.routa/routes.gen.ts`. Use this factory
 * when you need the same path-bound helper against a custom `TCtxByPath` map
 * (for example in tests, libraries, or tooling that does not rely on `Register`).
 *
 * @returns A function that accepts a route path and returns a config helper for that path.
 */
export function createRouteRootFactory<
	TCtxByPath extends Record<string, Partial<Record<HttpMethod, unknown>>>,
	TFactoryCtxByPath = {},
>() {
	return function createRouteRoot<const TPath extends keyof TCtxByPath & string>(_path: TPath) {
		return function routeRoot<
			const TConfig extends RouteRootConfigForCtx<
				TCtxByPath[TPath],
				FactoryCtxByScope<TFactoryCtxByPath, TPath>
			>
				& NoExtraRouteKeys<TConfig>
				& MethodRules<TConfig>,
		>(config: TConfig): TConfig {
			return config;
		};
	};
}

type FactoryCtxByScope<
	TFactoryCtxByPath,
	TPath extends string,
> = TPath extends keyof TFactoryCtxByPath ? TFactoryCtxByPath[TPath] : {};

/**
 * Creates a route definition factory for a specific path.
 *
 * @param _path - The route path used to select the matching context type
 * @returns A function that accepts a route configuration for the selected path
 */
export function createRouteRoot<const TPath extends keyof RegisteredRouteCtxByPath>(_path: TPath) {
	return function routeRoot<
		const TConfig extends RouteRootConfigForCtx<
			RegisteredRouteCtxByPath[TPath],
			FactoryCtxByScope<RegisteredFactoryCtxByPath, TPath>
		>
			& NoExtraRouteKeys<TConfig>
			& MethodRules<TConfig>,
	>(config: TConfig): TConfig {
		return config;
	};
}

/**
 * Fixes the requirement interface for middleware that needs injected services. Name the result
 * and reuse it: `const defineCacheMiddleware = createMiddleware<CacheRequirements>();`, then
 * `defineCacheMiddleware({ requiresServices: ["cache"], ... })`. The callback sees
 * `CacheRequirements` as `ctx.services`, and `routa check` verifies that every placement provides
 * compatible services before the middleware runs.
 *
 * @returns A helper that checks a contract against the requirement interface and returns it
 *   unchanged
 */
export function createMiddleware<
	TServices extends object & ServiceContractRules<TServices> & RequirementRules<TServices> = never,
>(): MiddlewareHelper<TServices>;
/**
 * Preserves a middleware contract's type information.
 *
 * @param contract - The middleware contract to preserve
 * @returns The provided middleware contract
 */
export function createMiddleware<
	const TRequires extends readonly RegisteredCtxKey[] = readonly RegisteredCtxKey[],
	const TProvides extends MiddlewareProvidesSpec = Record<never, never>,
	const TRejects extends MiddlewareRejectsSpec = Record<never, never>,
	const TInput extends RouteInput | undefined = undefined,
	const TPrincipal extends true | undefined = undefined,
>(
	contract: MiddlewareContract<TRequires, TProvides, TRejects, TInput, undefined, TPrincipal> & {
		readonly rejects?: ResponseChecks<NoInfer<TRejects>>;
		readonly provides?: ReservedContextChecks<NoInfer<TProvides>>;
	},
): MiddlewareContract<TRequires, TProvides, TRejects, TInput, undefined, TPrincipal>;
export function createMiddleware(contract?: AnyMiddlewareContract): unknown {
	return contract ?? ((helperContract: AnyMiddlewareContract) => helperContract);
}

/**
 * Checks a middleware contract against one requirement interface. It infers `requires`,
 * `provides`, `rejects`, and `input` as {@link createMiddleware} does, and `requiresServices`
 * must list exactly the interface's names.
 */
export type MiddlewareHelper<TServices extends object> = <
	const TRequires extends readonly RegisteredCtxKey[] = readonly RegisteredCtxKey[],
	const TProvides extends MiddlewareProvidesSpec = Record<never, never>,
	const TRejects extends MiddlewareRejectsSpec = Record<never, never>,
	const TInput extends RouteInput | undefined = undefined,
	const TNames extends readonly (keyof TServices & string)[] = readonly (keyof TServices
		& string)[],
	// Last, so existing calls that pass type arguments explicitly keep their meaning.
	const TPrincipal extends true | undefined = undefined,
>(
	contract: MiddlewareContract<TRequires, TProvides, TRejects, TInput, TServices, TPrincipal> & {
		readonly requiresServices: RequiredServiceNames<TServices, TNames>;
		readonly rejects?: ResponseChecks<NoInfer<TRejects>>;
		readonly provides?: ReservedContextChecks<NoInfer<TProvides>>;
	},
) => MiddlewareContract<TRequires, TProvides, TRejects, TInput, TServices, TPrincipal>;

/**
 * A requirement interface names at least one service, each with a string name, so
 * `requiresServices` can list every one of them.
 */
type RequirementRules<TServices> = (keyof TServices extends never
	? {
			readonly "A requirement interface names at least one service. Use createMiddleware(contract) for middleware without services.": never;
		}
	: unknown)
	& (Exclude<keyof TServices, string> extends never
		? unknown
		: { readonly "Name each required service with a string, not a number or symbol.": never });

type RequiredServiceNames<TServices extends object, TNames extends readonly unknown[]> = TNames
	& RequirementListChecks<TServices, NoInfer<TNames>>;

/**
 * Fails a `requiresServices` list that is not a literal list of names, leaves out a name the
 * requirement interface declares, or repeats one.
 */
type RequirementListChecks<
	TServices,
	TNames extends readonly unknown[],
> = (number extends TNames["length"]
	? { readonly "requiresServices must be a literal list of service names.": never }
	: unknown) & {
	readonly [
		K in Exclude<keyof TServices, TNames[number]> as `requiresServices must list "${K & string}".`
	]: never;
} & {
	readonly [
		K in RepeatedNames<TNames> & string as `requiresServices lists "${K}" more than once.`
	]: never;
};

/** The names a `requiresServices` tuple lists more than once. */
type RepeatedNames<TNames extends readonly unknown[], TSeen = never> = TNames extends readonly [
	infer THead,
	...infer TRest,
]
	? (THead extends TSeen ? THead : never) | RepeatedNames<TRest, TSeen | THead>
	: never;

/** The reason supplied to cooperative work when the shutdown budget expires. */
export class RequestCancellationError extends Error {
	readonly reason = "shutdown";
	constructor() {
		super("Shutdown deadline exceeded.");
		this.name = "RequestCancellationError";
	}
}

// Zod installs parsing methods lazily. Lock the public shape without freezing the parser.
function fixedObject<const T extends z.ZodRawShape>(fields: T) {
	const schema = z.object(fields);
	Object.freeze(schema.shape);
	return schema;
}

const noStore = Object.freeze({ "cache-control": "no-store" } as const);

/** Shared rejection for policies that disclose no details about a denial. */
export const authorizationDenied = Object.freeze({
	rejects: Object.freeze({
		authorizationDenied: Object.freeze({
			status: 403,
			schema: fixedObject({
				type: z.literal(forbidden.type),
				title: z.literal(forbidden.title),
				status: z.literal(forbidden.status),
				code: z.literal(forbidden.code),
			}),
			headers: fixedObject({ "cache-control": z.literal("no-store") }),
		} as const),
	}),
	result: Object.freeze({
		type: "authorizationDenied",
		data: forbidden,
		headers: noStore,
	} as const),
});

/** The bodyless form of `authorizationDenied`, for guards an explicit HEAD operation reaches. */
export const authorizationDeniedHead = Object.freeze({
	rejects: Object.freeze({
		authorizationDenied: Object.freeze({
			status: 403,
			headers: fixedObject({ "cache-control": z.literal("no-store") }),
		} as const),
	}),
	result: Object.freeze({ type: "authorizationDenied", headers: noStore } as const),
});

/** Only the default map can omit denial. A bodyless 403 also fits its status and headers. */
type DenialRequirement<T, Default = typeof authorizationDenied.rejects> = [T, Default] extends [
	Default,
	T,
]
	? unknown
	: { denial: { rejects: T } };

/** A record with exactly one named rejection. */
type OneRejection<T> = {
	[K in keyof T]: { readonly [P in K]: T[P] } & { readonly [P in Exclude<keyof T, K>]?: never };
}[keyof T];

/**
 * The rejection an authorization guard returns after its check is false: one declared rejection
 * and either its fixed result or a callback, given the check's arguments, that returns it.
 */
export type AuthorizationDenial<TRejects extends MiddlewareRejectsSpec, TArgs> = {
	readonly rejects: TRejects & OneRejection<TRejects> & ResponseChecks<NoInfer<TRejects>>;
	readonly result:
		| MiddlewareRejectResult<TRejects>
		| ((args: TArgs) => MaybePromise<MiddlewareRejectResult<TRejects>>);
};

/** The arguments a policy and its denial result receive: the guard's input and context. */
type AuthorizationArgs<
	TRequires extends readonly RegisteredCtxKey[],
	TInput extends RouteInput | undefined,
	TServices extends object | undefined,
> = Omit<MiddlewareRunArgs<TRequires, {}, TInput, TServices, true>, "next">;

/** What `createAuthorizationMiddleware` accepts. */
export type AuthorizationOptions<
	TRequires extends readonly RegisteredCtxKey[],
	TInput extends RouteInput | undefined,
	TRejects extends MiddlewareRejectsSpec,
	TServices extends object | undefined = undefined,
> = {
	action?: string;
	requires?: TRequires;
	input?: TInput;
	denial?: AuthorizationDenial<TRejects, AuthorizationArgs<TRequires, TInput, TServices>>;
	check: (args: AuthorizationArgs<TRequires, TInput, TServices>) => MaybePromise<boolean>;
} & DenialRequirement<TRejects>;

/**
 * Checks an authorization guard against one requirement interface, as
 * `createMiddleware<Requirements>()` does: `requiresServices` lists exactly its names, and the
 * policy and denial result see exactly that interface as `ctx.services`.
 */
export type AuthorizationHelper<TServices extends object> = <
	const TRequires extends readonly RegisteredCtxKey[] = readonly [],
	const TInput extends RouteInput | undefined = undefined,
	const TRejects extends MiddlewareRejectsSpec = typeof authorizationDenied.rejects,
	const TNames extends readonly (keyof TServices & string)[] = readonly (keyof TServices
		& string)[],
>(
	options: AuthorizationOptions<TRequires, TInput, TRejects, TServices> & {
		readonly requiresServices: RequiredServiceNames<TServices, TNames>;
	},
) => MiddlewareContract<TRequires, {}, TRejects, TInput, TServices, true>;

/**
 * Bind a requirement interface for authorization guards that use application services, as
 * `createMiddleware<Requirements>()` does for ordinary middleware.
 */
export function createAuthorizationMiddleware<
	TServices extends object & ServiceContractRules<TServices> & RequirementRules<TServices> = never,
>(): AuthorizationHelper<TServices>;
/** Run an application policy after requireAuth(), using ordinary middleware outcomes. */
export function createAuthorizationMiddleware<
	const TRequires extends readonly RegisteredCtxKey[] = readonly [],
	const TInput extends RouteInput | undefined = undefined,
	const TRejects extends MiddlewareRejectsSpec = typeof authorizationDenied.rejects,
>(
	options: AuthorizationOptions<TRequires, TInput, TRejects>,
): MiddlewareContract<TRequires, {}, TRejects, TInput, undefined, true>;
export function createAuthorizationMiddleware<
	TServices extends object & ServiceContractRules<TServices> & RequirementRules<TServices>,
	TRequires extends readonly RegisteredCtxKey[],
	TInput extends RouteInput | undefined,
	TRejects extends MiddlewareRejectsSpec,
>(options?: AuthorizationOptions<TRequires, TInput, TRejects>): unknown {
	if (options)
		return createMiddleware<TRequires, {}, TRejects, TInput, true>(authorizationContract(options));

	const define = createMiddleware<TServices>();
	return function <
		const TRequires extends readonly RegisteredCtxKey[],
		const TInput extends RouteInput | undefined,
		const TRejects extends MiddlewareRejectsSpec,
		const TNames extends readonly (keyof TServices & string)[],
	>(
		guard: AuthorizationOptions<TRequires, TInput, TRejects, TServices> & {
			readonly requiresServices: RequiredServiceNames<TServices, TNames> & ServiceNames<TServices>;
		},
	) {
		return define<TRequires, {}, TRejects, TInput, TNames, true>({
			...authorizationContract(guard),
			requiresServices: guard.requiresServices,
		});
	};
}

function authorizationContract<
	TRequires extends readonly RegisteredCtxKey[],
	TInput extends RouteInput | undefined,
	TRejects extends MiddlewareRejectsSpec,
	TServices extends object | undefined,
>(options: AuthorizationOptions<TRequires, TInput, TRejects, TServices>) {
	const { action, check, denial = authorizationDenied, requires, input } = options;
	const { rejects, result } = denial as AuthorizationDenial<
		TRejects,
		AuthorizationArgs<TRequires, TInput, TServices>
	>;
	if (Object.keys(rejects).length !== 1)
		throw new TypeError("An authorization denial declares exactly one rejection");
	return {
		...(requires && { requires }),
		...(input && { input }),
		requiresPrincipal: true as const,
		...(action !== undefined && { openapi: { permissions: [action] } }),
		rejects,
		async run({ input, ctx, next }: MiddlewareRunArgs<TRequires, {}, TInput, TServices, true>) {
			const allowed = await check({ input, ctx });
			if (typeof allowed !== "boolean")
				throw contractViolation(new TypeError("Authorization policy must return a boolean"));
			if (allowed) return next();
			return typeof result === "function" ? await result({ input, ctx }) : result;
		},
	};
}
