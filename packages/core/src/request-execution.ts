import { requestLifetimes } from "./request-lifecycle.js";
import { reservedContext } from "@routa-ts/contract-rules";
import { ZodError, type z } from "zod";
import {
	type AuthContext,
	authenticationFailure,
	type Principal,
	resolveAuthentication,
	type RouteAuthentication,
} from "./authentication.js";
import type {
	AnyRouteContract,
	MiddlewareContract,
	RequestErrorDiagnostic,
	RequestErrorStage,
	RouteInput,
} from "./index.js";
import { type HandlerOutputIssue, InvalidHandlerOutputError } from "./handler-output-error.js";
import type { RoutaLogger } from "./logger.js";
import type { FrameworkEvent } from "./logger-registry.js";
import { requestErrorCode, thrownValue, wrapThrown } from "./request-errors.js";
import { loggedMethod, type RequestIdentity, type RequestState } from "./request-identity.js";
import {
	type CookieEntry,
	planCookies,
	resolveCookieEffects,
	serializeCookieEffect,
} from "./response-cookies.js";
import type { SettledOptions } from "./settled-options.js";
import { lifecycleHeaders, resolveHeaders, serializeHeaders } from "./response-headers.js";
import {
	type CleanupScope,
	createCleanupScope,
	exactServices,
	logCleanupFailure,
	type RequestServicesDeclaration,
	type ServiceMapping,
} from "./services.js";

type RuntimeResult = {
	type: string;
	data?: unknown;
};

/**
 * The result that ends a request and who produced it: the route handler or one terminal
 * middleware. A result is checked only against its producer's own declared outcomes.
 */
type ProducedResult = {
	result: RuntimeResult;
	outcomes: Readonly<Record<string, RuntimeOutcome>>;
	/** Names the producer in messages, such as `the route handler` or `middleware[0]`. */
	producer: string;
	/** Names one of its outcomes in messages, such as `middleware[0] reject "expired"`. */
	label: (type: string) => string;
};

type RuntimeOutcome = {
	status: number;
	description?: string;
	schema?: z.ZodTypeAny;
	headers?: z.ZodTypeAny;
	cookies?: readonly unknown[];
};

/**
 * A validated handler result, already serialized: either JSON body text or an intentionally empty
 * body, with the serialized response headers and cookies its outcome declared.
 */
type ValidatedResult = {
	status: number;
	headers: ReadonlyArray<readonly [string, string]>;
	cookies: readonly CookieEntry[];
} & ({ body: false } | { body: true; text: string });

export type RuntimeRouteContract = AnyRouteContract & {
	run: (args: {
		input: Record<string, unknown>;
		ctx: Record<string, unknown>;
		response: Readonly<Record<string, (...args: unknown[]) => RuntimeResult>>;
	}) => RuntimeResult | Promise<RuntimeResult>;
	middleware?: readonly RuntimeMiddlewareContract[];
};

type RuntimeMiddlewareContract = Omit<MiddlewareContract, "requiresServices"> & {
	requiresServices?: readonly string[];
	run?: (args: {
		input: Record<string, unknown>;
		ctx: Record<string, unknown>;
		next: (ctx?: Record<string, unknown>) => Promise<object>;
	}) => unknown;
};

type RequestExecutorOptions = {
	/** The application's settled options this route reads. */
	application: Pick<SettledOptions, "validateResponses" | "lifecycleHeaders" | "report">;
	createContext?: (() => unknown | Promise<unknown>) | undefined;
	/** The application instance's services, exposed as `ctx.services`. */
	services?: ServiceMapping | undefined;
	env?: object | undefined;
	/**
	 * Credential orchestration for this route, which resolves `ctx.auth` from the schemes it
	 * accepts before anything else reads the request.
	 */
	authentication?: RouteAuthentication | undefined;
	/** Whether the route is an explicit HEAD operation, whose authentication outcomes have no body. */
	head?: boolean | undefined;
	/** The route file's, then the method's, request-scoped services. */
	requestServices?: readonly RequestScope[] | undefined;
	/** Names the route in messages, such as `GET /orders`. */
	route?: string | undefined;
	/** The route's path pattern, which framework events log instead of the request's path. */
	path: string;
	/** Names each middleware in messages, such as `withCache`, in chain order. */
	middlewareNames?: readonly string[] | undefined;
};

/** A request-scoped services factory, with the name messages use for it. */
export type RequestScope = RequestServicesDeclaration & { readonly label: string };

/**
 * The context one part of the chain sees, and the services it was given. Each request-scoped
 * services factory starts a new stage, so earlier middleware keep the services they started with.
 */
type Stage = {
	readonly ctx: Record<string, unknown>;
	readonly env: object | undefined;
	readonly services: ServiceMapping | undefined;
	/** The request's `ctx.auth`, the same in every stage; absent without authentication. */
	readonly auth?: AuthContext | undefined;
	readonly principalIdentity: Principal | undefined;
	readonly signal: AbortSignal;
	/** The request's identity, the same in every stage. */
	readonly identity: RequestIdentity;
	/** The request logger, bound to the identity, the same in every stage. */
	readonly logger: RoutaLogger;
};

type RequestExecutor = (
	request: Request,
	params: Record<string, string>,
	state: RequestState,
) => Promise<Response>;

/**
 * Prepares a route's execution pipeline independently of Hono registration.
 *
 * Request-scoped services are released after the response is prepared and the chain has unwound:
 * method services first, then route-file services, each in reverse registration order. Cleanup
 * failures are logged and never replace the response. Everything the request logs, its handler's
 * and services' events included, goes through the request logger, which carries its identity.
 */
export function createRequestExecutor(
	contract: RuntimeRouteContract,
	options: RequestExecutorOptions,
): RequestExecutor {
	const execute = async (
		request: Request,
		params: Record<string, string>,
		state: RequestState,
		constructed: CleanupScope[],
		failures: FailureStages,
	): Promise<Response> => {
		// Reading the deprecation can run application getters; it prepares the response.
		const lifecycle = failures.sync("response", () =>
			lifecycleHeaders(contract.deprecation, options.application.lifecycleHeaders),
		);
		const select = (produced: ProducedResult) =>
			failures.sync("response", () =>
				finalizeResponse(
					validateResult(produced, options.application.validateResponses),
					lifecycle,
				),
			);
		// Credentials resolve before negotiation, input, and middleware, so a request presenting an
		// invalid credential fails the same way whatever else it gets wrong.
		const { authentication } = options;
		const resolved =
			authentication
			&& (await failures.at("authentication", () =>
				resolveAuthentication(authentication, request, {
					logger: state.logger,
					services: options.services,
				}),
			));

		if (resolved && !("auth" in resolved)) {
			const { result, outcome } = authenticationFailure(resolved, options.head);
			return select({
				result,
				outcomes: { [result.type]: outcome },
				producer: "Routa authentication",
				label: (type) => `outcome "${type}"`,
			});
		}

		if (!acceptsJson(request)) {
			return new Response("Not Acceptable", { status: 406 });
		}

		const inputReader = new RequestInputReader(request, params);
		const input = await failures.at("input", () => inputReader.parse(contract.input));
		const ctx = await failures.at("context", async () => {
			const value = toRecord(options.createContext ? await options.createContext() : {});
			assertNotReserved(value, "createContext() returned", "env");
			assertNotReserved(value, "createContext() returned", "signal");
			assertNoServices(value, "createContext() returned");
			// A copy, so `ctx.services` can be defined even when createContext returns a frozen
			// object. Copying reads its getters, so a getter that throws fails this stage.
			return { ...value };
		});
		const first: Stage = {
			env: options.env,
			ctx: middlewareContext(ctx, options.env),
			services: options.services,
			auth: resolved?.auth,
			principalIdentity: resolved?.identity,
			signal: requestLifetimes.get(request)?.signal ?? new AbortController().signal,
			identity: identityOf(state),
			logger: state.logger,
		};

		exposeFramework(ctx, first);

		return await runWithMiddleware(
			contract,
			input,
			first,
			inputReader,
			failures,
			{ scopes: options.requestServices ?? [], constructed, request },
			(index) =>
				`${options.middlewareNames?.[index] || `middleware[${index}]`}${options.route ? ` on ${options.route}` : ""}`,
			select,
		);
	};

	return async (request, params, state) => {
		const constructed: CleanupScope[] = [];
		const failures = new FailureStages();
		let response: Response;

		try {
			response = await execute(request, params, state, constructed, failures);
		} catch (error) {
			if (requestLifetimes.get(request)?.isCancellation(thrownValue(error)))
				return stoppingResponse();
			const stage = failures.of(error);
			response = failedResponse(error, stage === "policy");

			// Only a failure Routa answers with a server error is unexpected. Rejected input answers
			// 4xx; declared outcomes and rejects never reach this catch.
			if (response.status >= 500) {
				// Both come from Routa's own records, so neither reads what application code threw.
				const thrown = thrownValue(error);
				const diagnostic: RequestErrorDiagnostic = Object.freeze({
					// Classified by what was thrown, so a body's own throw is unexpected, not a violation.
					code: requestErrorCode(thrown),
					// Every part of the chain records its stage; `handler` is never reached.
					stage: stage === "policy" ? "middleware" : (stage ?? "handler"),
					...identityOf(state),
					method: loggedMethod(request.method),
					route: options.path,
					status: response.status,
				});

				try {
					logRequestError(state.event, diagnostic, error);
				} catch {
					// A failing logger must not skip reporting or cleanup, or replace the error response.
				}

				options.application.report?.(thrown, diagnostic);
			}
		} finally {
			if (constructed.length) requestLifetimes.get(request)?.cleaning();
			for (const scope of constructed.reverse()) {
				await scope
					.release()
					.catch((cleanupError: unknown) => logCleanupFailure(state.logger, cleanupError));
			}
		}

		return response;
	};
}
/**
 * Runs route middleware and the final handler in sequence.
 *
 * Middleware either returns one of its own rejects, ending the request, or calls `next()` and
 * returns its result unchanged. A middleware that returns anything else after `next()` fails, so
 * no middleware can change or add to the selected outcome's response. Context updates passed to
 * `next()` are merged into the context of every stage so far, so earlier middleware see them as
 * before.
 *
 * `ctx.services` is reserved for injected services: it cannot be passed to `next()`, written, or
 * replaced. A request-scoped services factory runs when the chain reaches its position, receives
 * the context so far, and starts a new stage whose `ctx.services` adds its services. Earlier
 * stages keep their own mapping, even after `next()` resolves. A factory failure ends the chain
 * there, so later factories, middleware, and the handler never run, and the request fails as an
 * internal server error whatever the factory threw. Its scope is registered for cleanup before
 * the factory runs, so cleanup it already registered is released with the other scopes.
 *
 * The response is fixed where its outcome is selected: `select` validates and serializes the
 * result before the chain unwinds, so later changes to objects the result shared with application
 * code cannot reach the wire.
 *
 * @param contract - The route contract to execute
 * @param routeInput - Parsed input passed to the final handler
 * @param first - The context, services, and request logger the first middleware sees
 * @param inputReader - Reader used to parse middleware-specific input
 * @param failures - Records the stage where each failure happened
 * @param requestServices - The request-scoped factories, and the cleanup scopes of those started
 * @param label - Names the middleware at an index, and its route, in messages
 * @param select - Turns the result that ends the request into its response
 * @returns The response of the selected outcome
 */
async function runWithMiddleware(
	contract: RuntimeRouteContract,
	routeInput: Record<string, unknown>,
	first: Stage,
	inputReader: RequestInputReader,
	failures: FailureStages,
	requestServices: {
		request: Request;
		scopes: readonly RequestScope[];
		constructed: CleanupScope[];
	},
	label: (index: number) => string,
	select: (produced: ProducedResult) => Response,
): Promise<Response> {
	const middleware = contract.middleware ?? [];

	async function startStage(scope: RequestScope, stage: Stage): Promise<Stage> {
		assertBindingsKept(stage);
		const earlier = withoutFramework(stage);
		const factoryCtx: Record<string, unknown> = { ...earlier };
		exposeFramework(factoryCtx, stage);
		Object.freeze(factoryCtx);

		// Registered before the factory runs, so a failed factory's partial cleanup is released
		// with the other scopes once the chain has unwound.
		const cleanup = createCleanupScope(requestLifetimes.get(requestServices.request)?.failed);
		requestServices.constructed.push(cleanup);
		let mapping: ServiceMapping;
		try {
			const value = await scope.factory({
				// exposeFramework added the identity the context type requires.
				ctx: factoryCtx as Parameters<RequestScope["factory"]>[0]["ctx"],
				onCleanup: cleanup.onCleanup,
			});
			mapping = exactServices(value, scope.names, scope.label);
		} catch (error) {
			throw new RequestServicesError(error);
		}

		const services = Object.freeze({ ...stage.services, ...mapping });
		const next: Stage = { ...stage, ctx: middlewareContext(earlier, stage.env), services };
		exposeFramework(earlier, next);
		return next;
	}

	async function dispatch(index: number, stages: readonly Stage[]): Promise<Response> {
		for (const scope of requestServices.scopes) {
			if (scope.after === index) {
				const stage = stages.at(-1) as Stage;
				stages = [...stages, await failures.at("services", () => startStage(scope, stage))];
			}
		}

		const item = middleware[index];

		if (!item) {
			return await failures.at("handler", () => runHandler(stages.at(-1) as Stage));
		}

		// A contract can compute `run`; reading it is part of the middleware's stage.
		const run = failures.sync("middleware", () => item.run);

		if (!run) {
			return await dispatch(index + 1, stages);
		}

		return await failures.at("middleware", () => runMiddleware(index, item, run, stages));
	}

	async function runHandler(stage: Stage): Promise<Response> {
		const { ctx } = stage;
		// Framework-owned context is applied last so middleware or a low-level
		// createContext implementation cannot replace the configured logger or services.
		const response = Object.create(null) as Record<string, (...args: unknown[]) => RuntimeResult>;
		for (const [type, outcome] of Object.entries(contract.responses)) {
			response[type] = (...args) => buildResult(type, outcome, args);
		}
		assertBindingsKept(stage);
		const handlerCtx = { ...ctx };
		exposeFramework(handlerCtx, stage);
		const result = await contract.run({
			input: routeInput,
			ctx: handlerCtx,
			response: Object.freeze(response),
		});

		if (isRuntimeResult(result)) {
			return select({
				result,
				outcomes: contract.responses,
				producer: "the route handler",
				label: (type) => `outcome "${type}"`,
			});
		}

		throw new InvalidHandlerOutputError("Handler returned invalid output.");
	}

	async function runMiddleware(
		index: number,
		item: RuntimeMiddlewareContract,
		run: NonNullable<RuntimeMiddlewareContract["run"]>,
		stages: readonly Stage[],
	): Promise<Response> {
		const { ctx, services, auth, principalIdentity } = stages.at(-1) as Stage;
		assertMiddlewareRequires(item.requires, ctx);
		assertMiddlewareServices(item.requiresServices, services, label(index));

		let nextCalled = false;
		let downstream: Response | undefined;
		// next() resolves to this token, never to the selected result itself, so middleware cannot
		// read or mutate the outcome; returning the token is how it continues.
		const continuation = Object.freeze(Object.create(null) as object);
		const input = await failures.at("input", () => inputReader.parse(item.input));
		// Called as a method of its contract, so a `run() {}` method can read `this`.
		let finished = false;
		let continuationWork: Promise<object> | undefined;
		async function proceed(providedCtx: Record<string, unknown>) {
			assertNoReservedContext(providedCtx, "Middleware passed next()");
			const provided = parseMiddlewareProvides(item.provides, providedCtx);
			for (const stage of stages) Object.assign(stage.ctx, provided);
			assertBindingsKept(stages.at(-1) as Stage);
			downstream = await dispatch(index + 1, stages);
			return continuation;
		}
		let result: unknown;
		const requiresPrincipal = item.requiresPrincipal;
		try {
			if (requiresPrincipal && !sameIdentity(auth, ctx.auth, principalIdentity)) {
				throw new InvalidHandlerOutputError("Middleware requires an authenticated principal.");
			}
			result = Reflect.apply(run, item, [
				{
					input,
					ctx,
					next: (providedCtx = {}) => {
						if (finished || nextCalled) {
							const refused = Promise.reject(
								new Error("Middleware next() called multiple times or after middleware settled."),
							);
							// Keep the rejection observable to callers even if they detach it.
							void refused.catch(() => {});
							return refused;
						}
						nextCalled = true;
						continuationWork = proceed(providedCtx);
						// Observe a detached rejection even while the middleware is still running.
						void continuationWork.catch(() => {});
						return continuationWork;
					},
				},
			]);
			// A synchronous return closes next() before any queued microtask can call it.
			if (
				result !== null
				&& (typeof result === "object" || typeof result === "function")
				&& "then" in result
				&& typeof result.then === "function"
			)
				result = await result;
		} catch (error) {
			// A guard's own validation failure is private. Failures from next() already
			// have a stage, including downstream request input that must still answer 400.
			if (requiresPrincipal) failures.mark(error, "policy");
			throw error;
		} finally {
			finished = true;
			// Promise.all([next(), audit()]) can reject while next() still uses services.
			// Join it without replacing the middleware's own outcome.
			if (continuationWork) await Promise.allSettled([continuationWork]);
		}

		assertBindingsKept(stages.at(-1) as Stage);

		if (nextCalled) {
			if (!downstream || result !== continuation) {
				throw new InvalidHandlerOutputError(
					"Middleware called next() and then returned something other than next()'s result. A continuing middleware returns next()'s result unchanged; it cannot change the selected outcome or add headers or cookies to it.",
				);
			}

			return downstream;
		}

		if (isRuntimeResult(result)) {
			return select({
				result,
				outcomes: item.rejects ?? {},
				producer: `middleware[${index}]`,
				label: (type) => `middleware[${index}] reject "${type}"`,
			});
		}

		throw new InvalidHandlerOutputError("Middleware returned invalid output.");
	}

	return await dispatch(0, [first]);
}

// An absent key cannot use a non-writable own property: "env" in ctx must remain false.
// Protect the shared stage even while downstream middleware is awaiting next().
function middlewareContext(
	ctx: Record<string, unknown>,
	env: object | undefined,
): Record<string, unknown> {
	if (env !== undefined) return ctx;
	return new Proxy(ctx, {
		defineProperty(target, key, descriptor) {
			if (key === "env")
				throw new InvalidHandlerOutputError(
					"Middleware cannot define the reserved application environment ctx.env.",
				);
			return Reflect.defineProperty(target, key, descriptor);
		},
		setPrototypeOf() {
			throw new InvalidHandlerOutputError("Middleware cannot change the context prototype.");
		},
	});
}

/**
 * Fails when middleware wrote `ctx.env` or `ctx.services`. An absent key has no guard, so a write
 * that bypassed the types, before or after `next()`, is caught here.
 */
function assertBindingsKept(stage: Stage): void {
	if (stage.env === undefined) assertNotReserved(stage.ctx, "Middleware wrote", "env");
	if (servicesChanged(stage.ctx, stage.services)) {
		assertNoServices(stage.ctx, "Middleware wrote");
	}
}

/**
 * Copies a stage's context without the values each stage exposes for itself: `services`, the
 * request identity and logger, and `auth` when Routa owns it. Without authentication, `auth` is
 * ordinary middleware context.
 */
function withoutFramework(stage: Stage): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(stage.ctx).filter(
			([key]) =>
				key !== "env"
				&& key !== "services"
				&& key !== "signal"
				&& key !== "requestId"
				&& key !== "correlationId"
				&& key !== "logger"
				&& (key !== "auth" || stage.auth === undefined),
		),
	);
}

/**
 * Builds a handler result from a builder call: a body outcome takes `(data, headers?)`, a bodyless
 * outcome takes `(headers?)`.
 */
function buildResult(
	type: string,
	outcome: RuntimeOutcome,
	args: readonly unknown[],
): RuntimeResult & { headers?: unknown } {
	const [data, headers] = outcome.schema ? args : [undefined, args[0]];

	return {
		type,
		...(outcome.schema && args.length > 0 ? { data } : {}),
		...(headers === undefined ? {} : { headers }),
	};
}

class RequestInputReader {
	private bodyParsed = false;
	private bodyValue: unknown;

	constructor(
		private readonly request: Request,
		private readonly params: Record<string, string>,
	) {}

	async parse(input: RouteInput | undefined) {
		if (!input) {
			return {};
		}

		const request = this.request;
		const url = new URL(request.url);

		return {
			...(input.params ? { params: parseSchema(input.params, this.params) } : {}),
			...(input.query
				? { query: parseSchema(input.query, Object.fromEntries(url.searchParams)) }
				: {}),
			...(input.headers
				? { headers: parseSchema(input.headers, Object.fromEntries(request.headers)) }
				: {}),
			...(input.cookies ? { cookies: parseSchema(input.cookies, parseCookies(request)) } : {}),
			...(input.body ? { body: parseSchema(input.body, await this.parseBody()) } : {}),
		};
	}

	private async parseBody(): Promise<unknown> {
		if (this.bodyParsed) {
			return this.bodyValue;
		}

		this.bodyValue = await parseBody(this.request);
		this.bodyParsed = true;
		return this.bodyValue;
	}
}

/**
 * Parses a JSON request body.
 *
 * @param request - The incoming request
 * @returns The parsed JSON value
 * @throws {UnsupportedMediaTypeError} When the request content type is not JSON
 * @throws {InvalidJsonBodyError} When the body cannot be parsed as JSON
 */
async function parseBody(request: Request): Promise<unknown> {
	const contentType = request.headers.get("content-type") ?? "";

	if (!isJsonMediaType(contentType)) {
		throw new UnsupportedMediaTypeError();
	}

	try {
		return await request.json();
	} catch {
		throw new InvalidJsonBodyError();
	}
}

/**
 * Parses a value with the given schema.
 *
 * @param schema - The schema used to validate and transform the value
 * @param value - The value to parse
 * @returns The parsed value
 */
function parseSchema(schema: z.ZodTypeAny, value: unknown): unknown {
	return schema.parse(value);
}

/**
 * Reads one value a middleware passed to `next()`. A getter that throws a `ZodError` is the
 * application's own code failing, like a throwing refinement, not a value that failed `provides`.
 */
function providedValue(providedCtx: Record<string, unknown>, key: string): unknown {
	try {
		return providedCtx[key];
	} catch (error) {
		if (error instanceof ZodError) {
			thrownBySchemaCode.add(error);
		}

		throw error;
	}
}

/** `ZodError`s a schema's own code threw, rather than ones describing a value that failed it. */
const thrownBySchemaCode = new WeakSet<ZodError>();

/**
 * The invalid-output error Routa answers a failed output check with: the same message and issues
 * whether the value failed the schema or a refinement threw a `ZodError`, so middleware that
 * catches `next()` sees what it always has. A thrown one also carries the original, which
 * `onRequestError` receives.
 */
function outputSchemaError(
	message: string,
	error: ZodError,
	path: readonly PropertyKey[] = [],
): InvalidHandlerOutputError {
	const issues = handlerOutputIssues(error, path);
	return thrownBySchemaCode.has(error)
		? outputCodeError(message, error, issues)
		: new InvalidHandlerOutputError(message, issues);
}

/**
 * Parses a value application code produced, such as a response body or provided context.
 *
 * @throws {ZodError} When the value does not match the schema, or the schema's own code, such as a
 *   refinement, threw one; {@link outputSchemaError} tells the two apart
 * @throws What the schema's own code threw, when it is anything else, answered as any unexpected
 *   error is
 */
function parseOutput(schema: z.ZodTypeAny, value: unknown): unknown {
	let failure: ZodError;

	try {
		const parsed = schema.safeParse(value);

		if (parsed.success) {
			return parsed.data;
		}

		// Reading the issues runs the schema's error maps, which are application code too.
		failure = parsed.error;
		void failure.issues;
	} catch (error) {
		if (error instanceof ZodError) {
			thrownBySchemaCode.add(error);
		}

		throw error;
	}

	throw failure;
}

/**
 * Ensures middleware required context keys are present before the middleware runs.
 *
 * @param requires - Context keys declared by the middleware
 * @param ctx - Shared request context
 */
function assertMiddlewareRequires(
	requires: readonly string[] | undefined,
	ctx: Record<string, unknown>,
): void {
	for (const key of requires ?? []) {
		if (!(key in ctx)) {
			throw new Error(`Middleware requires ctx.${key}, but it was not provided.`);
		}
	}
}

/**
 * Whether middleware wrote `ctx.services`: any own key when the application has no services,
 * even one set to `undefined`, or a different value when it has them.
 */
function servicesChanged(
	ctx: Record<string, unknown>,
	services: ServiceMapping | undefined,
): boolean {
	return services === undefined ? Object.hasOwn(ctx, "services") : ctx.services !== services;
}

/**
 * Whether `ctx.auth` is still the request's authenticated context with the identity
 * authentication produced. A principal getter that throws counts as a mismatch, so its error,
 * which may carry provider detail, never reaches the response.
 */
function sameIdentity(
	auth: AuthContext | undefined,
	current: unknown,
	identity: Principal | undefined,
): boolean {
	if (auth?.status !== "authenticated" || current !== auth || !identity) return false;
	try {
		return auth.principal.id === identity.id && auth.principal.type === identity.type;
	} catch {
		return false;
	}
}

/**
 * Ensures the services a middleware requires are on its stage's `ctx.services` before it runs.
 * Only names are checked, not the services' members. `routa check` reports the same placement
 * problem from source; this covers metadata or contracts that bypassed it.
 *
 * @param requires - The services the middleware declares in `requiresServices`
 * @param services - The services its stage exposes
 * @param label - Names the middleware and its route in the message
 */
function assertMiddlewareServices(
	requires: readonly string[] | undefined,
	services: ServiceMapping | undefined,
	label: string,
): void {
	const missing = (requires ?? []).find((name) => !services || !Object.hasOwn(services, name));

	if (missing !== undefined) {
		throw new Error(
			`Middleware ${label} requires service ${JSON.stringify(missing)}, but ctx.services does not provide it where the middleware runs. Declare ${JSON.stringify(missing)} in a services scope that runs before the middleware.`,
		);
	}
}

/**
 * Fails when a `next()` payload claims a context key Routa reserves.
 *
 * @param value - The `next()` payload
 * @param source - Who supplied the value, for the message
 */
function assertNoReservedContext(value: unknown, source: string): void {
	for (const key of Object.keys(reservedContext)) {
		assertNotReserved(value, source, key as keyof typeof reservedContext);
	}
}

/**
 * Fails when a context value claims `services`, which Routa reserves for injected services.
 *
 * @param value - The context object
 * @param source - Who supplied the value, for the message
 */
function assertNoServices(value: unknown, source: string): void {
	assertNotReserved(value, source, "services");
}

function assertNotReserved(
	value: unknown,
	source: string,
	key: keyof typeof reservedContext,
): void {
	if (
		value !== null
		&& (typeof value === "object" || typeof value === "function")
		&& Object.hasOwn(value, key)
	) {
		const { reason, advice } = reservedContext[key];
		throw new InvalidHandlerOutputError(
			`${source} ctx.${key}, which Routa reserves for ${reason}. ${advice}`,
		);
	}
}

/**
 * Exposes a stage's services, the request's authentication, its identity, and its request logger
 * as readonly `ctx.services`, `ctx.auth`, `ctx.requestId`, `ctx.correlationId`, and `ctx.logger`,
 * which cannot be reassigned or deleted. Without services or authentication those keys stay
 * absent. The identity keys are always defined, `correlationId` as `undefined` when Routa accepted
 * none, so no code can assign one Routa did not accept. Middleware types do not offer
 * `ctx.logger`, but it is defined there too, so an assignment fails instead of reaching later
 * middleware.
 */
function exposeFramework(
	ctx: Record<string, unknown>,
	stage: Pick<Stage, "signal" | "env" | "services" | "auth" | "identity" | "logger">,
): void {
	const define = (key: string, value: unknown) =>
		Object.defineProperty(ctx, key, {
			value,
			enumerable: true,
			writable: false,
			configurable: false,
		});

	for (const [key, value] of [
		["env", stage.env],
		["services", stage.services],
		["auth", stage.auth],
	] as const) {
		if (value) {
			define(key, value);
		}
	}

	define("signal", stage.signal);
	define("requestId", stage.identity.requestId);
	define("correlationId", stage.identity.correlationId);
	define("logger", stage.logger);
}

/**
 * Validates context values provided by middleware against declared Zod schemas.
 *
 * @param provides - Middleware `provides` schemas
 * @param providedCtx - Context values passed to `next()`
 * @returns Parsed declared values; context keys absent from `provides` are omitted
 */
function parseMiddlewareProvides(
	provides: Record<string, z.ZodTypeAny> | undefined,
	providedCtx: Record<string, unknown>,
): Record<string, unknown> {
	const validated: Record<string, unknown> = {};

	for (const [key, schema] of Object.entries(provides ?? {})) {
		try {
			validated[key] = parseOutput(schema, providedValue(providedCtx, key));
		} catch (error) {
			if (error instanceof ZodError) {
				throw outputSchemaError("Middleware provided context that does not match schema.", error, [
					key,
				]);
			}

			throw error;
		}
	}

	return validated;
}

/**
 * Parses cookies from the request header.
 *
 * Values are `decodeURIComponent`'d when possible; malformed percent-encoding is
 * kept as the raw cookie value so parsing never throws.
 *
 * @param request - The request containing the `cookie` header
 * @returns A record of cookie names to decoded values
 */
function parseCookies(request: Request): Record<string, string> {
	const header = request.headers.get("cookie");

	if (!header) {
		return {};
	}

	return Object.fromEntries(
		header.split(";").flatMap((item) => {
			const index = item.indexOf("=");

			if (index === -1) {
				return [];
			}

			const key = item.slice(0, index).trim();

			if (!key) {
				return [];
			}

			return [[key, decodeCookieValue(item.slice(index + 1).trim())]];
		}),
	);
}

/**
 * Decodes a cookie value with `decodeURIComponent`, falling back to the raw
 * string when the value contains malformed percent-encoding.
 */
function decodeCookieValue(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function parseMediaRanges(header: string): Array<{ type: string; subtype: string; q: number }> {
	return header.split(",").flatMap((item) => {
		const [mediaRange = "", ...parameters] = item.split(";").map((part) => part.trim());
		const [type, subtype] = mediaRange.toLowerCase().split("/");

		if (!type || !subtype) {
			return [];
		}

		const qParameter = parameters.find((parameter) => parameter.toLowerCase().startsWith("q="));
		const q = qParameter ? Number(qParameter.slice(2)) : 1;

		if (!Number.isFinite(q) || q < 0 || q > 1) {
			return [];
		}

		return [{ type, subtype, q }];
	});
}

function isJsonMediaType(value: string): boolean {
	return parseMediaRanges(value).some(
		({ type, subtype }) =>
			type === "application" && (subtype === "json" || subtype.endsWith("+json")),
	);
}

function acceptsJson(request: Request): boolean {
	const accept = request.headers.get("accept");

	if (!accept) {
		return true;
	}

	const matches = parseMediaRanges(accept)
		.map((range, index) => ({
			...range,
			index,
			specificity: jsonAcceptSpecificity(range.type, range.subtype),
		}))
		.filter((range) => range.specificity >= 0)
		.sort((left, right) => {
			if (right.specificity !== left.specificity) {
				return right.specificity - left.specificity;
			}

			if (right.q !== left.q) {
				return right.q - left.q;
			}

			return left.index - right.index;
		});

	return (matches[0]?.q ?? 0) > 0;
}

/**
 * Scores how specifically an Accept media range matches JSON responses.
 *
 * Higher scores win during negotiation. `application/json` is most specific,
 * then `application/` + `*+json`, then `application/` + `*`, then `*` + `/` + `*`.
 */
function jsonAcceptSpecificity(type: string, subtype: string): number {
	if (type === "application" && subtype === "json") {
		return 3;
	}

	if (type === "application" && subtype.endsWith("+json")) {
		return 2;
	}

	if (type === "application" && subtype === "*") {
		return 1;
	}

	if (type === "*" && subtype === "*") {
		return 0;
	}

	return -1;
}

export function stoppingResponse() {
	return problem("https://routa-ts.dev/problems/stopping", "Service Unavailable", 503);
}

function problem(
	type: string,
	title: string,
	status: number,
	extra?: Record<string, unknown>,
): Response {
	return json(
		jsonText({
			type,
			title,
			status,
			...extra,
		}),
		status,
	);
}

/**
 * Validates a handler result against the declared response contract.
 *
 * Structural checks (known outcome, data presence, transport safety) always run.
 * Zod parsing is gated by `validateResponse`. It only checks that the handler value is
 * valid and unchanged: the handler value is always what gets sent, never the parsed one.
 *
 * Route outcomes and terminal middleware rejects share this path, so both get the same body,
 * header, cookie, and validation behavior. A result is checked only against its producer's own
 * outcomes: a handler cannot return a reject, and a middleware cannot return another's.
 *
 * @param produced - The result that ends the request and the outcomes its producer declares.
 * @param validateResponse - Whether to parse response data through its declared schema.
 * @returns A validated runtime result with the corresponding HTTP status.
 */
function validateResult(produced: ProducedResult, validateResponse: boolean): ValidatedResult {
	const { result } = produced;
	const response = Object.hasOwn(produced.outcomes, result.type)
		? produced.outcomes[result.type]
		: undefined;

	if (!response) {
		throw new InvalidHandlerOutputError(
			`${produced.producer} returned unknown response type "${result.type}"; it can only return its own outcomes.`,
		);
	}

	const headers = validatedHeaders(result, response, validateResponse);
	const cookies = validatedCookies(result, response, validateResponse, produced.label(result.type));

	if (!response.schema) {
		if (result.data !== undefined) {
			throw new InvalidHandlerOutputError(
				`Response type "${result.type}" declares no schema and cannot return data.`,
			);
		}

		return { body: false, status: response.status, headers, cookies };
	}

	if (!("data" in result)) {
		throw new InvalidHandlerOutputError(
			`Response type "${result.type}" declares a schema and requires data.`,
		);
	}

	if (isBodylessStatus(response.status)) {
		throw new InvalidHandlerOutputError(
			`Response type "${result.type}" uses status ${response.status}, which cannot have a body.`,
		);
	}

	const text = jsonText(result.data);

	if (validateResponse) {
		try {
			// Zod can hand back references shared with the handler value, so a refinement may
			// mutate both. Compare against the wire copy taken before parsing.
			const snapshot: unknown = JSON.parse(text);

			assertUnchanged(parseOutput(response.schema, result.data), snapshot);
			assertUnchanged(result.data, snapshot);
		} catch (error) {
			if (error instanceof ZodError) {
				throw outputSchemaError(
					"Handler returned response data that does not match schema.",
					error,
				);
			}

			throw error;
		}
	}

	return { body: true, text, status: response.status, headers, cookies };
}

/**
 * Checks and serializes the headers a result writes for its outcome.
 *
 * Declared names, required presence, and safe serialization are checked in every mode. Zod parsing
 * and the comparison with the handler value follow `validateResponse`, like the body.
 */
function validatedHeaders(
	result: RuntimeResult & { headers?: unknown },
	outcome: RuntimeOutcome,
	validateResponse: boolean,
): ReadonlyArray<readonly [string, string]> {
	const values = resolveHeaders(result.type, outcome, result.headers);
	const serialized = serializeHeaders(result.type, outcome, values);

	if (validateResponse && outcome.headers) {
		try {
			assertUnchanged(parseOutput(outcome.headers, values), { ...values }, ["headers"]);
		} catch (error) {
			if (error instanceof ZodError) {
				throw outputSchemaError(
					"Handler returned response headers that do not match schema.",
					error,
					["headers"],
				);
			}

			throw error;
		}
	}

	return serialized;
}

/**
 * Checks and serializes the cookie effects a result writes for its outcome.
 *
 * Declared handles, one effect per identity, and safe encoding are checked in every mode. Zod
 * parsing and the comparison with the handler value follow `validateResponse`, like the body.
 * Route outcomes and terminal middleware rejects both come through here, so they share one path.
 */
function validatedCookies(
	result: RuntimeResult & { cookies?: unknown },
	outcome: RuntimeOutcome,
	validateResponse: boolean,
	producer: string,
): readonly CookieEntry[] {
	return resolveCookieEffects(result.type, outcome, result.cookies).map((effect) => {
		const entry = serializeCookieEffect(result.type, effect, producer);

		if (validateResponse && effect.kind === "set") {
			try {
				assertUnchanged(parseOutput(effect.cookie.schema, effect.value), effect.value, [
					"cookies",
					effect.cookie.name,
				]);
			} catch (error) {
				if (error instanceof ZodError) {
					throw outputSchemaError(
						"Handler returned a cookie value that does not match schema.",
						error,
						["cookies", effect.cookie.name],
					);
				}

				throw error;
			}
		}

		return entry;
	});
}

/**
 * Fails when parsing changed the handler value, so a mutating schema is caught in
 * development instead of silently producing a different body in production.
 */
function assertUnchanged(
	parsed: unknown,
	original: unknown,
	root: readonly PropertyKey[] = [],
): void {
	let path: readonly PropertyKey[] | undefined;

	try {
		path = firstChange(parsed, original, root);
	} catch (error) {
		// The comparison runs the value's own `toJSON()` and getters; a `ZodError` they throw is
		// the application's code failing, like a throwing refinement.
		if (error instanceof ZodError) {
			thrownBySchemaCode.add(error);
		}

		throw error;
	}

	if (path) {
		throw new InvalidHandlerOutputError(
			`Handler returned response ${root[0] === "headers" ? "headers" : root[0] === "cookies" ? "cookies" : "data"} that its schema would change. Response schemas must not change values.`,
			[{ code: "response_value_changed", path }],
		);
	}
}

/** Returns the path of the first difference between two JSON-like values, if any. */
function firstChange(
	parsed: unknown,
	original: unknown,
	path: readonly PropertyKey[],
): readonly PropertyKey[] | undefined {
	const left = toJsonValue(parsed);
	const right = toJsonValue(original);

	if (Array.isArray(left) && Array.isArray(right)) {
		if (left.length !== right.length) {
			return path;
		}

		for (const [index, item] of left.entries()) {
			const change = firstChange(item, right[index], [...path, index]);

			if (change) {
				return change;
			}
		}

		return undefined;
	}

	if (isPlainObject(left) && isPlainObject(right)) {
		const keys = new Set([...definedKeys(left), ...definedKeys(right)]);

		for (const key of keys) {
			const change = firstChange(left[key], right[key], [...path, key]);

			if (change) {
				return change;
			}
		}

		return undefined;
	}

	return Object.is(left, right) || left === right ? undefined : path;
}

/** Applies `toJSON` so dates and similar values compare as they would on the wire. */
function toJsonValue(value: unknown): unknown {
	if (
		typeof value === "object"
		&& value !== null
		&& "toJSON" in value
		&& typeof value.toJSON === "function"
	) {
		return value.toJSON();
	}

	return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keys that survive JSON serialization. */
function definedKeys(value: Record<string, unknown>): string[] {
	return Object.keys(value).filter((key) => value[key] !== undefined);
}

function handlerOutputIssues(
	error: ZodError,
	prefix: readonly PropertyKey[] = [],
): HandlerOutputIssue[] {
	return error.issues.map((issue) => ({
		code: issue.code,
		path: [...prefix, ...issue.path],
	}));
}

/**
 * Determines whether a value matches the runtime result shape.
 *
 * @param value - The value to check
 * @returns `true` if the value is a non-null object with a string `type` property, `false` otherwise.
 */
function isRuntimeResult(value: unknown): value is RuntimeResult {
	return (
		typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
	);
}

/**
 * Converts an object-like value to a plain record.
 *
 * @returns The value as a record when it is a non-array object
 * @throws {InvalidHandlerOutputError} When the value is not a plain object
 */
function toRecord(value: unknown): Record<string, unknown> {
	if (typeof value === "object" && value !== null && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}

	throw new InvalidHandlerOutputError(
		`createContext() must return a plain object, received ${value === null ? "null" : Array.isArray(value) ? "array" : typeof value}.`,
	);
}

/**
 * The one place a handled outcome becomes a `Response`.
 *
 * It combines the transport headers Routa owns (`content-type` for a JSON body, none for a bodyless
 * outcome), the outcome's declared headers, the lifecycle headers, and the cookie plan, which
 * becomes repeated `Set-Cookie` fields. A header has one owner:
 * a declared header that a lifecycle header or a transport header also claims fails instead of
 * overwriting.
 *
 * @param response - The validated outcome, with its serialized declared headers
 * @param lifecycle - Lifecycle headers for the route, keyed by lowercase name
 * @throws {InvalidHandlerOutputError} When two owners claim one header
 */
function finalizeResponse(
	response: ValidatedResult,
	lifecycle: Readonly<Record<string, string>>,
): Response {
	const headers = new Headers();

	for (const [name, value] of response.headers) {
		if (Object.hasOwn(lifecycle, name) || headers.has(name)) {
			throw new InvalidHandlerOutputError(
				`Header "${name}" has more than one owner, so Routa will not overwrite it.`,
			);
		}

		headers.set(name, value);
	}

	for (const [name, value] of Object.entries(lifecycle)) {
		headers.set(name, value);
	}

	for (const field of planCookies(response.cookies)) {
		headers.append("set-cookie", field);
	}

	return response.body
		? json(response.text, response.status, headers)
		: new Response(null, { status: response.status, headers });
}

/**
 * A thrown value's message for Routa's own error text. Reading it can run application code, such
 * as a revoked Proxy's traps, so a value that cannot be described gets a fixed text instead.
 */
function describeThrown(error: unknown): string {
	try {
		return String(error instanceof Error ? error.message : error);
	} catch {
		return "the thrown value could not be described";
	}
}

/**
 * Serializes a response body as JSON, the representation that goes on the wire.
 *
 * @throws {InvalidHandlerOutputError} When JSON has no representation for the value
 * @throws {InvalidHandlerOutputError} When serializing throws, for a bigint, a circular reference, or the
 *   value's own `toJSON()` or getter; it carries what was thrown, which `onRequestError` receives
 */
function jsonText(data: unknown): string {
	let text: string | undefined;

	try {
		text = JSON.stringify(data);
	} catch (error) {
		throw outputCodeError(`Failed to serialize response as JSON: ${describeThrown(error)}`, error);
	}

	if (text === undefined) {
		throw new InvalidHandlerOutputError("Response data cannot be serialized as JSON.");
	}

	return text;
}

/**
 * Creates a JSON response from serialized body text.
 *
 * @param text - The JSON body text
 * @param status - The HTTP status code for the response
 * @returns A `Response` with a JSON body and `application/json; charset=utf-8` content type
 */
function json(text: string, status: number, headers: HeadersInit = {}): Response {
	const responseHeaders = new Headers(headers);
	responseHeaders.set("content-type", "application/json; charset=utf-8");

	return new Response(text, { status, headers: responseHeaders });
}

/**
 * Determines whether HTTP forbids a response body for a status (204, 205, and 304).
 *
 * This describes the status only. An outcome without a `schema` is also bodyless, whatever its status.
 */
export function isBodylessStatus(status: number): boolean {
	return status === 204 || status === 205 || status === 304;
}

/**
 * Converts a failure into its HTTP response, without letting the failure break the conversion: a
 * value whose type cannot be checked, such as a revoked Proxy, is answered with the generic `500`.
 */
function failedResponse(error: unknown, policy: boolean): Response {
	try {
		return errorResponse(error, policy);
	} catch {
		return internalErrorResponse();
	}
}

/**
 * Converts an error into an HTTP response.
 *
 * @returns A response that maps known error types to problem JSON responses.
 */
function errorResponse(error: unknown, policy: boolean): Response {
	if (error instanceof InvalidHandlerOutputError) {
		return problem("https://routa-ts.dev/problems/handler-output", "Invalid handler output", 500);
	}

	if (error instanceof InvalidJsonBodyError) {
		return problem("https://routa-ts.dev/problems/invalid-json", "Invalid JSON body", 400);
	}

	if (error instanceof UnsupportedMediaTypeError) {
		return problem(
			"https://routa-ts.dev/problems/unsupported-media-type",
			"Unsupported Media Type",
			415,
		);
	}

	if (!policy && error instanceof ZodError) {
		return problem("https://routa-ts.dev/problems/validation", "Validation failed", 400, {
			issues: error.issues.map((issue) => ({
				path: issue.path,
				message: issue.message,
			})),
		});
	}

	return internalErrorResponse();
}

/** Routa's generic `500` problem, which says nothing about what failed. */
export function internalErrorResponse(): Response {
	return problem("https://routa-ts.dev/problems/internal", "Internal Server Error", 500);
}

/**
 * Logs a failed server request through its request logger, so the event carries the request's
 * identity. It holds the method, the route pattern, the status, the failure's code and stage, and
 * for invalid handler output how many issues Routa found and their distinct codes. It never holds
 * the request's path, an issue's path, which can hold request data such as a record key, or any
 * error's message, name, or stack, which may carry credentials or personal data.
 */
export function logRequestError(
	event: FrameworkEvent,
	diagnostic: RequestErrorDiagnostic,
	error: unknown,
): void {
	event("error", "http.error", "Request failed.", {
		method: diagnostic.method,
		route: diagnostic.route,
		status: diagnostic.status,
		code: diagnostic.code,
		stage: diagnostic.stage,
		// Only an error Routa created is inspected, never a value application code threw.
		...(requestErrorCode(error) === "contract_violation"
			&& error instanceof InvalidHandlerOutputError
			&& error.issues && {
				issueCount: error.issues.length,
				issueCodes: [...new Set(error.issues.map((issue) => issue.code))].sort(),
			}),
	});
}

class InvalidJsonBodyError extends Error {}

class UnsupportedMediaTypeError extends Error {}

/**
 * A request services factory failed. `errorResponse` maps it to the generic `500` problem whatever
 * the factory threw, so a `ZodError` or similar never reads as a client error or reaches the client.
 */
class RequestServicesError extends Error {
	constructor(cause: unknown) {
		super("Request services construction failed.", { cause });
		wrapThrown(this, cause);
	}
}

/**
 * Application code threw while Routa checked or serialized a value it produced: a response body's
 * `toJSON()` or getter, or a schema refinement on a response or provided context. Routa answers it
 * as invalid handler output, whatever was thrown, so a `ZodError` never reads as a client error.
 *
 * This is the same `InvalidHandlerOutputError` Routa has always answered with, so middleware that
 * catches `next()` sees no new class or `cause`. `onRequestError` receives the thrown value, which
 * Routa remembers privately rather than as `cause`.
 */
function outputCodeError(
	message: string,
	thrown: unknown,
	issues?: readonly HandlerOutputIssue[],
): InvalidHandlerOutputError {
	return wrapThrown(new InvalidHandlerOutputError(message, issues), thrown);
}

/**
 * Records where a request failed. Each part of the chain marks a failure that passes through it,
 * and each value keeps its first mark, so a handler's error that middleware rethrows keeps the
 * handler's stage, even after middleware wrapped it and an outer middleware rethrew the original.
 * A different value that middleware throws instead is marked as its own. Errors are never
 * wrapped, so middleware that catches `next()` still sees what was thrown.
 */
class FailureStages {
	private readonly stages = new Map<unknown, RequestErrorStage | "policy">();

	/** Runs `step`, marking a failure it throws or rejects with as happening in `stage`. */
	async at<T>(stage: RequestErrorStage, step: () => T | Promise<T>): Promise<T> {
		try {
			return await step();
		} catch (error) {
			this.mark(error, stage);
			throw error;
		}
	}

	/** Like `at`, for a step that must stay synchronous. */
	sync<T>(stage: RequestErrorStage, step: () => T): T {
		try {
			return step();
		} catch (error) {
			this.mark(error, stage);
			throw error;
		}
	}

	/** The stage where `error` was first seen, if it was. */
	of(error: unknown): RequestErrorStage | "policy" | undefined {
		return this.stages.get(error);
	}

	mark(error: unknown, stage: RequestErrorStage | "policy"): void {
		// The value application code threw shares the stage of the error Routa wrapped it in, so
		// middleware that unwraps one from `next()` and rethrows it keeps the original stage.
		for (const value of [error, thrownValue(error)]) {
			if (!this.stages.has(value)) {
				this.stages.set(value, stage);
			}
		}
	}
}

/** The identity fields of a request's state, without its logger. */
function identityOf(state: RequestState): RequestIdentity {
	return {
		requestId: state.requestId,
		...(state.correlationId !== undefined && { correlationId: state.correlationId }),
	};
}
