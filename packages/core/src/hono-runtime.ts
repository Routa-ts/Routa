import { reservedAuthContext, reservedContext, requestIdHeader } from "@routa-ts/contract-rules";
import { type Context, Hono } from "hono";
import {
	isAuthenticationGuard,
	type RouteAuthentication,
	routeAuthentication,
} from "./authentication.js";
import type {
	AnyRouteContract,
	AuthenticationConfig,
	CorrelationConfig,
	HttpMethod,
	RequestErrorDiagnostic,
	RequestErrorReporter,
	ResponseValidation,
} from "./index.js";
import type { SignalCheck } from "./context-checks.js";
import type { RoutaLogger } from "./logger.js";
import { requestLoggers } from "./logger-registry.js";
import {
	createRequestExecutor,
	stoppingResponse,
	internalErrorResponse,
	isBodylessStatus,
	logRequestError,
	type RequestScope,
	type RuntimeRouteContract,
} from "./request-execution.js";
import {
	type CreateProjectApplicationOptions,
	loadProject,
	type ProjectApplication,
	type ProjectModuleLoader,
} from "./project.js";
import type { ReportRequestError } from "./request-errors.js";
import {
	acceptedCorrelation,
	loggedMethod,
	type RequestIdentity,
	type RequestState,
	unmatchedRoute,
} from "./request-identity.js";
import { cookieDeclarationProblem, cookieScopeWarnings } from "./response-cookies.js";
import {
	headerDeclarationProblem,
	lifecycleOwnedHeaders,
	type OwnedHeaders,
} from "./response-headers.js";
import {
	type ApplicationServicesDeclaration,
	exactServices,
	type CleanupScope,
	createCleanupScope,
	logCleanupFailure,
	type RequestServicesDeclaration,
	type ServiceMapping,
} from "./services.js";
import { type SettledOptions, settleOptions } from "./settled-options.js";

export { isBodylessStatus };
export type { ApplicationServicesDeclaration, RequestServicesDeclaration };
export type {
	CreateProjectApplicationOptions,
	ProjectApplication,
	ProjectModuleLoader,
	ServiceReplacements,
} from "./project.js";

type RuntimeMode = "dev" | "start";

type CheckedRoutes<R extends readonly HonoRoute<unknown>[]> = {
	[K in keyof R]: SignalCheck<R[K]>;
};

// An annotated route must check a promise's resolved value, not the promise as an object.
type InitialContext = object & { readonly signal?: never };
// Functions inherit Symbol.hasInstance. Plain data can have fields named call and apply.
type SynchronousContext = InitialContext & {
	readonly then?:
		| string
		| number
		| boolean
		| bigint
		| symbol
		| null
		| undefined
		| (object & { readonly [Symbol.hasInstance]?: never });
};
export type HonoRoute<TCtx = SynchronousContext> = {
	method: HttpMethod;
	path: string;
	contract: AnyRouteContract;
	createContext?: () => TCtx | Promise<InitialContext & TCtx>;
	/**
	 * The route file's and the method's services. Each factory runs once per request, after the
	 * middleware that precede it; its services join `ctx.services` for the rest of the chain.
	 */
	services?: RouteServices;
	/**
	 * The names messages use for each middleware in `contract.middleware`, in chain order, such as
	 * the export names `routa generate` read. Middleware without a name is called `middleware[i]`.
	 */
	middlewareNames?: readonly string[];
};

/** The request-scoped services one route method combines: its route file's, then its own. */
export type RouteServices = {
	readonly routeFile?: RequestServicesDeclaration | undefined;
	readonly method?: RequestServicesDeclaration | undefined;
};

export type CreateHonoAppOptions = {
	logger?: RoutaLogger;
	lifecycleHeaders?: boolean;
	/** Defaults to `"development"`. */
	responseValidation?: ResponseValidation;
	/** Explicit runtime command mode. Defaults to `"dev"` for direct low-level use. */
	runtimeMode?: RuntimeMode;
	/**
	 * The `authentication` from `createRouta`. Every route resolves `ctx.auth` from the request's
	 * credential before negotiation, input, and middleware, and `requireAuth` guards enforce it.
	 */
	authentication?: AuthenticationConfig;
	/** The `correlation` from `createRouta`: which request header carries a correlation ID. */
	correlation?: CorrelationConfig;
	/**
	 * The `onRequestError` from `createRouta`: observes each unexpected request failure and
	 * response contract violation, whether or not a logger is configured.
	 */
	onRequestError?: RequestErrorReporter;
};

export type CreateApplicationOptions = CreateHonoAppOptions & {
	env?: () => object | Promise<object>;
	/** The `services` factory from `createRouta` and the names its contract declares. */
	services?: ApplicationServicesDeclaration;
};

/** One application instance: its routes, its application services, and their cleanup. */
export type RoutaApplication = {
	/** Handles one request. Rejects once disposal has started. */
	readonly fetch: (request: Request) => Promise<Response>;
	/**
	 * Stops accepting requests, waits for accepted ones to settle, then releases application
	 * services once. Repeated and concurrent calls share one outcome. It rejects, after every
	 * cleanup callback has been attempted, when any of them failed. It sets no deadline: a request
	 * or callback that never settles keeps disposal pending.
	 */
	readonly dispose: () => Promise<void>;
};

/**
 * Creates an application instance: it runs the application services factory once, then
 * registers the routes with the services exposed as `ctx.services`.
 *
 * A factory failure rejects with the factory's error after the cleanup it registered has run.
 * A route registration failure releases the constructed services and rejects with the
 * registration error. Cleanup failures on these paths are logged and never replace the error.
 *
 * @param routes - Route definitions to register
 * @returns The application instance, once its services are constructed
 * @throws {TypeError} When `options.logger` is not a logger `createLogger` created
 */
export async function createApplication<const R extends readonly HonoRoute<unknown>[]>(
	routes: readonly HonoRoute<unknown>[] & R & CheckedRoutes<R>,
	options: CreateApplicationOptions = {},
): Promise<RoutaApplication> {
	const { services: declaration, env, ...appOptions } = options;
	// Settled before the services factory runs, so the factory cannot change what requests use.
	const settled = settleOptions(appOptions, {
		where: "createApplication received",
		turnOff: "Omit logger to turn logging off.",
	});
	return startApplication(routes, settled, declaration, env);
}

/** Safe startup failure. Never carries a loader error, cause or returned value. */
export class EnvironmentInitializationError extends Error {
	readonly code: "ROUTA_ENV_LOAD_FAILED" | "ROUTA_ENV_INVALID_RESULT";

	constructor(code: EnvironmentInitializationError["code"]) {
		super("Routa environment initialization failed.");
		this.code = code;
	}
}

// Only failures created by the loader boundary carry environment diagnostics.
// Never inspect arbitrary thrown values from services or module imports.
export const environmentFailures = new WeakMap<object, EnvironmentInitializationError["code"]>();
function environmentFailure(code: EnvironmentInitializationError["code"]) {
	const error = new EnvironmentInitializationError(code);
	environmentFailures.set(error, code);
	return error;
}

async function initializeEnvironment(
	load: NonNullable<CreateApplicationOptions["env"]>,
): Promise<object> {
	try {
		const value = await load();
		if (value !== null && typeof value === "object" && !Array.isArray(value)) return value;
	} catch {
		// Provider errors can contain credentials, including in their stack and cause.
		throw environmentFailure("ROUTA_ENV_LOAD_FAILED");
	}
	throw environmentFailure("ROUTA_ENV_INVALID_RESULT");
}

/** The owner retains the scope even if construction fails or is interrupted. */
export async function initializeApplication(
	routes: readonly HonoRoute<unknown>[],
	settled: SettledOptions,
	declaration: ApplicationServicesDeclaration | undefined,
	loadEnv: CreateApplicationOptions["env"],
	scope: CleanupScope,
	checkpoint: () => void = () => {},
) {
	const env = loadEnv === undefined ? undefined : await initializeEnvironment(loadEnv);
	checkpoint();
	let services: ServiceMapping | undefined;
	if (declaration) {
		// Copied before the factory runs, so the factory cannot change the contract.
		const names = [...declaration.names];
		services = exactServices(
			await declaration.factory({
				logger: settled.logger,
				onCleanup: scope.onCleanup,
				...(env && { env }),
			} as Parameters<typeof declaration.factory>[0]),
			names,
			"application services factory",
		);
	}
	checkpoint();
	return honoApp(routes, settled, services, env);
}

async function startApplication(
	routes: readonly HonoRoute<unknown>[],
	settled: SettledOptions,
	declaration: ApplicationServicesDeclaration | undefined,
	loadEnv: CreateApplicationOptions["env"],
): Promise<RoutaApplication> {
	const scope = createCleanupScope();
	let app: Hono;
	try {
		app = await initializeApplication(routes, settled, declaration, loadEnv, scope);
	} catch (error) {
		await scope
			.release()
			.catch((cleanupError: unknown) => logCleanupFailure(settled.logger, cleanupError));
		throw error;
	}

	const accepted = new Set<Promise<Response>>();
	let disposal: Promise<void> | undefined;

	return Object.freeze({
		fetch: async (request: Request) => {
			if (disposal) {
				throw new Error("This Routa application is being disposed, so it accepts no new requests.");
			}

			const response = Promise.resolve(app.fetch(request));
			accepted.add(response);

			try {
				return await response;
			} finally {
				accepted.delete(response);
			}
		},
		dispose: () =>
			(disposal ??= (async () => {
				await Promise.allSettled(accepted);
				await scope.release();
			})()),
	});
}

/**
 * Builds a project's application instance without listening: it loads the generated route
 * metadata, `src/routa.ts`, the route modules, and their middleware, then constructs the
 * application services. Generated test applications use this path. Production uses startServer.
 *
 * @param load - Imports a project module by its path from the project root
 * @throws When a replacement names a route, method, or scope that declares no services, when
 *   `src/routa.ts` or a route file and the generated metadata disagree about services, or when
 *   the application services factory fails
 */
export async function createProjectApplication(
	load: ProjectModuleLoader,
	options: CreateProjectApplicationOptions,
): Promise<ProjectApplication> {
	const { config, logger, routes, settled, services } = await loadProject(load, options);
	const replacement = options.replacements?.env;
	if (replacement !== undefined && config.env === undefined) {
		throw new TypeError("Cannot replace env without a configured environment loader.");
	}
	const application = await startApplication(
		routes,
		settled,
		services,
		replacement === undefined ? config.env : () => replacement,
	);
	return { application, config, logger, routes };
}

/**
 * Creates a Hono app for the provided routes. It provides no application services, so a route
 * that reads them needs {@link createApplication} with a services factory. Route-file and method
 * services from `routes[].services` still run.
 *
 * @param routes - Route definitions to register
 * @returns The configured Hono app
 * @throws {TypeError} When `options.logger` is not a logger `createLogger` created
 */
export function createHonoApp<const R extends readonly HonoRoute<unknown>[]>(
	routes: readonly HonoRoute<unknown>[] & R & CheckedRoutes<R>,
	options: CreateHonoAppOptions = {},
): Hono {
	const settled = settleOptions(options, {
		where: "createHonoApp received",
		turnOff: "Omit logger to turn logging off.",
	});
	return honoApp(routes, settled, undefined);
}

function honoApp(
	routes: readonly HonoRoute<unknown>[],
	settled: SettledOptions,
	services: ServiceMapping | undefined,
	env?: object,
): Hono {
	const app = new Hono();
	const methodsByShape = new Map<string, Set<string>>();
	const { authentication, correlationHeader, logger } = settled;
	const requests = identifyRequests(app, logger, correlationHeader, settled.report);

	const registeredRoutes = new Set<string>();

	for (const route of routes) {
		if ((route.method as string) === "options") {
			throw new Error(
				`OPTIONS ${route.path} cannot be declared explicitly. Routa generates OPTIONS from the path's route methods.`,
			);
		}
	}

	// Hono answers with the first registered route that matches, so register in precedence
	// order: at the first segment where two paths differ in kind, the static one goes first.
	// Paths with the same shape, such as /:slug and /:id, match the same requests, so they stay
	// together. Within a shape, whatever the parameter names, Hono dispatches HEAD through its GET
	// router, so explicit HEAD contracts go first as guarded GET handlers that win without
	// intercepting real GETs.
	const registrationRoutes = routes
		.map((route, index) => ({ route, index, shape: pathShape(route.path) }))
		.sort(
			(left, right) =>
				compareShapes(left.shape, right.shape)
				|| Number(right.route.method === "head") - Number(left.route.method === "head")
				|| compareText(left.route.path, right.route.path)
				|| left.index - right.index,
		);

	for (const [position, { route, shape }] of registrationRoutes.entries()) {
		const method = route.method.toUpperCase();
		const routeKey = `${method} ${route.path}`;
		const declared = route.contract as RuntimeRouteContract;
		// The one place a route's accepted schemes are decided, from every requireAuth in its chain.
		const middleware = declared.middleware ?? [];
		const prepared = routeAuthentication(middleware, authentication, routeKey, method === "HEAD");
		const contract: RuntimeRouteContract =
			prepared.middleware === middleware
				? declared
				: {
						...declared,
						middleware: prepared.middleware as NonNullable<RuntimeRouteContract["middleware"]>,
					};

		if (registeredRoutes.has(routeKey)) {
			throw new Error(`Duplicate route registration: ${routeKey}`);
		}

		registeredRoutes.add(routeKey);

		if ((route.method === "get" || route.method === "head") && contract.input?.body) {
			throw new Error(`${route.method.toUpperCase()} ${route.path} cannot declare a request body.`);
		}

		assertOutcomeDeclarations(
			contract,
			route.path,
			route.method,
			settled.lifecycleHeaders,
			correlationHeader,
			logger,
		);
		assertUniqueOutcomeNames(contract, route.path, method, prepared.authentication);
		assertReservedContext(contract, routeKey, authentication !== undefined);
		assertRouteServices(route, routeKey, services);

		const methods = methodsByShape.get(shape) ?? new Set<string>();
		methods.add(method);
		methodsByShape.set(shape, methods);

		const honoMethod = route.method === "head" ? "GET" : method;
		const executeRoute = createRequestExecutor(contract, {
			application: settled,
			createContext: route.createContext,
			env,
			services,
			authentication: prepared.authentication,
			head: method === "HEAD",
			requestServices: requestScopes(route.services, routeKey),
			route: routeKey,
			path: route.path,
			middlewareNames: route.middlewareNames,
		});

		app.on(honoMethod, route.path, async (context, next) => {
			if (route.method === "head" && context.req.raw.method !== "HEAD") {
				return await next();
			}

			return requests.answer(context, route.path, (state) =>
				executeRoute(context.req.raw, context.req.param(), state),
			);
		});

		// A shape's OPTIONS and 405 answers follow all of its routes, so a request for a static
		// path with an undeclared method stops there instead of reaching a dynamic path after it.
		if (registrationRoutes[position + 1]?.shape !== shape) {
			registerPathFallbacks(route.path, methods);
		}
	}

	return app;

	function registerPathFallbacks(path: string, methods: ReadonlySet<string>): void {
		const allowedMethods = new Set(methods);

		if (allowedMethods.has("GET")) {
			allowedMethods.add("HEAD");
		}

		allowedMethods.add("OPTIONS");
		const allow = Array.from(allowedMethods).sort().join(", ");

		app.on("OPTIONS", path, (context) =>
			requests.answer(
				context,
				path,
				() =>
					new Response(null, {
						status: 204,
						headers: automaticOptionsHeaders(context.req.raw, allow),
					}),
			),
		);

		app.all(path, (context) =>
			requests.answer(
				context,
				path,
				() =>
					new Response("Method Not Allowed", {
						status: 405,
						headers: {
							allow,
						},
					}),
			),
		);
	}
}

/** A request's identity, the route pattern that matched it, and the response Routa prepared for it. */
type TrackedRequest = {
	readonly requestId: string;
	/** Removed when a mounted Routa app refuses the request, so the owner never echoes or logs it. */
	correlationId?: string;
	route?: string;
	prepared?: Response;
};

const identityKey = Symbol.for("@routa-ts/core/request-identity");

/**
 * The identity of each request a Routa app is handling, by its Hono context. When one Routa app
 * is mounted in another with `route()`, Hono passes one context through both, so the mounted app
 * finds the request already identified and refuses it. The map is registered globally, like the
 * created-logger brand, so a mounted app that loaded another copy of `@routa-ts/core` still finds
 * the identity.
 */
const identified: WeakMap<Context, TrackedRequest> = ((
	globalThis as { [identityKey]?: WeakMap<Context, TrackedRequest> }
)[identityKey] ??= new WeakMap());

/** What Hono's error says when nothing on the app returned a response or called `next()`. */
const unansweredMessage =
	"Context is not finalized. Did you forget to return a Response object or `await next()`?";

/**
 * Gives every request that reaches the app its identity, before anything else runs: a generated
 * UUID, the caller's correlation ID when the configured header carries a valid one, and a request
 * logger bound to both. Once the response is prepared, it sets `x-request-id` last, over any value
 * something else wrote, echoes an accepted correlation ID or removes the correlation header when
 * it accepted none, and logs `http.response.prepared`.
 *
 * Routa does not support mounting one Routa app in another with `route()`. The first Routa app a
 * request reaches owns its identity, so an app that finds the request already identified is
 * mounted in another and refuses every request it receives, whatever would answer it: a Routa
 * route, a Hono handler added to it, or nothing. It takes the correlation ID out of the identity,
 * so the owner neither echoes nor logs it, and answers Routa's internal `500`, which it logs and
 * reports as a `configuration_error`.
 *
 * Routa writes these headers in place only on a response it prepared for this request. Any other
 * response, such as one a handler added to the returned Hono app reuses across requests, or one
 * whose headers are immutable, is copied first, so one request's identity never reaches another's.
 * A response the runtime cannot copy, such as a `101` upgrade response, is returned as it is,
 * without identity headers, and its event still logs its status.
 *
 * When nothing on the app answers a request, Hono fails it only after the whole chain returns,
 * where Routa cannot identify the response. The owner raises the same error inside the chain
 * instead, once every middleware on it has had its chance to answer, so Hono's error handler, or
 * one the application set with `onError`, answers it there and the answer carries the identity.
 *
 * The event says the response was prepared, not that it was sent or received: Routa logs it
 * before the body is transmitted. A request whose handling throws past Hono logs nothing.
 *
 * @returns `answer` records the route pattern that matched a request, calls `respond` with this
 *   app's state for it, and records the response Routa prepared
 */
function identifyRequests(
	app: Hono,
	logger: RoutaLogger,
	correlationHeader: string | undefined,
	report: ReportRequestError | undefined,
): {
	answer: (
		context: Context,
		path: string,
		respond: (state: RequestState) => Response | Promise<Response>,
	) => Promise<Response>;
} {
	const deriveLogger = requestLoggers(logger);
	// This app's view of each request it owns: its identity, and this app's request logger.
	const states = new WeakMap<Context, RequestState>();
	const stateFor = ({ requestId, correlationId }: RequestIdentity): RequestState => ({
		requestId,
		...(correlationId !== undefined && { correlationId }),
		// Both names are bound on every request, `correlationId` without a value when none was
		// accepted, so no binding of the configured logger and no event data can supply either.
		...deriveLogger({ requestId, correlationId }),
	});

	app.use(
		"*",
		async (context, next) => {
			const owner = identified.get(context);

			if (owner) {
				// Assigned rather than returned, so the refusal replaces a response outer middleware
				// already set before calling `next()`. That response is cleared first, because Hono's
				// setter copies an existing response's headers onto the new one.
				const refusal = refuse(context, owner);
				context.res = undefined;
				context.res = refusal;
				return;
			}

			const startedAt = performance.now();
			const requestId = crypto.randomUUID();
			const correlationId =
				correlationHeader === undefined
					? undefined
					: acceptedCorrelation(context.req.raw.headers, correlationHeader);
			const request: TrackedRequest = {
				requestId,
				...(correlationId !== undefined && { correlationId }),
			};
			const state = stateFor(request);
			identified.set(context, request);
			states.set(context, state);

			await next();

			if (context.res === request.prepared || adoptResponse(context)) {
				const { headers } = context.res;
				headers.set(requestIdHeader, requestId);

				// Routa owns the configured correlation header, so a response never presents a value
				// Routa did not accept, such as one a handler forwarded from upstream. No other header
				// Routa writes can be the correlation header, and no other header is touched.
				if (correlationHeader !== undefined) {
					if (request.correlationId === undefined) {
						headers.delete(correlationHeader);
					} else {
						headers.set(correlationHeader, request.correlationId);
					}
				}
			}

			// A mounted app that refused the request took its correlation ID out of the identity.
			const logged = request.correlationId === correlationId ? state : stateFor(request);
			logged.event("info", "http.response.prepared", "Response prepared.", {
				method: loggedMethod(context.req.raw.method),
				route: request.route ?? unmatchedRoute,
				status: context.res.status,
				durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
			});
		},
		async (context, next) => {
			await next();

			// Only the owner gets here: a mounted app refuses the request without calling `next()`.
			// Reading `context.res` here would make Hono create a placeholder 200 response.
			if (!context.finalized) {
				throw new Error(unansweredMessage);
			}
		},
	);

	const tracked = (context: Context) => {
		const request = identified.get(context);
		const state = states.get(context);

		if (!request || !state) {
			throw new Error("Routa received a request its identity middleware did not see.");
		}

		return { request, state };
	};

	const refuse = (context: Context, request: TrackedRequest) => {
		delete request.correlationId;
		const diagnostic: RequestErrorDiagnostic = Object.freeze({
			code: "configuration_error",
			stage: "identity",
			requestId: request.requestId,
			method: loggedMethod(context.req.raw.method),
			route: request.route ?? unmatchedRoute,
			status: 500,
		});

		try {
			logRequestError(stateFor(request).event, diagnostic, undefined);
		} catch {
			// A failing logger must not skip reporting or replace the error response.
		}

		report?.(
			new Error(
				"This Routa app is mounted in another Routa app with route(), which Routa does not support. Put its routes in the outer app's src/routes/ folders, or mount a plain Hono app instead.",
			),
			diagnostic,
		);
		return internalErrorResponse();
	};

	return {
		answer: async (context, path, respond) => {
			const { request, state } = tracked(context);
			request.route = path;
			const response = await respond(state);
			request.prepared = response;
			return response;
		},
	};
}

/**
 * Replaces a response Routa did not prepare with a copy whose headers Routa may write.
 *
 * @returns `false`, leaving the response as it is, when the runtime cannot copy it: the
 *   `Response` constructor accepts only statuses 200 to 599, so a `101` upgrade response a
 *   runtime built itself has no copy
 */
function adoptResponse(context: Context): boolean {
	let copy: Response;

	try {
		copy = new Response(context.res.body, context.res);
	} catch {
		return false;
	}

	context.res = copy;
	return true;
}

/**
 * Builds automatic OPTIONS headers without granting cross-origin access.
 *
 * `Allow` describes HTTP method support for every OPTIONS request. A browser
 * preflight also receives the derived method list and cache variance metadata;
 * an explicit CORS policy remains responsible for `Access-Control-Allow-Origin`
 * and allowed request headers.
 */
function automaticOptionsHeaders(request: Request, allow: string): Headers {
	const headers = new Headers({ allow });
	const origin = request.headers.get("origin");
	const requestedMethod = request.headers.get("access-control-request-method");

	if (origin && requestedMethod) {
		headers.set("access-control-allow-methods", allow);
		headers.set("vary", "Origin, Access-Control-Request-Method, Access-Control-Request-Headers");
	}

	return headers;
}

/**
 * Rejects outcome declarations that HTTP or the route method forbids, before the app serves traffic.
 *
 * TypeScript and `routa check` report the same rules earlier. This keeps hand-built contracts honest.
 */
function assertOutcomeDeclarations(
	contract: RuntimeRouteContract,
	path: string,
	method: HttpMethod,
	lifecycleHeaders: boolean | undefined,
	correlationHeader: string | undefined,
	logger: RoutaLogger,
): void {
	const label = `${method.toUpperCase()} ${path}`;
	const owned = {
		lifecycle: lifecycleOwnedHeaders(contract.deprecation, lifecycleHeaders),
		correlation: correlationHeader,
	};

	for (const [name, outcome] of Object.entries(contract.responses)) {
		const problem = outcomeProblem(outcome, method, owned);

		if (problem) {
			throw new Error(`Outcome "${name}" on ${label} ${problem}`);
		}

		warnCookieScopes(logger, `Outcome "${name}" on ${label}`, outcome);
	}

	for (const item of contract.middleware ?? []) {
		for (const [name, outcome] of Object.entries(item.rejects ?? {}) as Array<
			[string, { status: number; schema?: unknown; headers?: unknown; cookies?: unknown }]
		>) {
			const problem = outcomeProblem(outcome, method, owned);

			if (problem) {
				throw new Error(`Middleware reject "${name}" on ${label} ${problem}`);
			}

			warnCookieScopes(logger, `Middleware reject "${name}" on ${label}`, outcome);
		}
	}
}

/** Logs a warning for each name an outcome declares with more than one scope. */
function warnCookieScopes(
	logger: RoutaLogger,
	label: string,
	outcome: { cookies?: unknown },
): void {
	for (const warning of cookieScopeWarnings(outcome.cookies)) {
		logger.warn("cookies.scope", `${label}: ${warning}`);
	}
}

function outcomeProblem(
	outcome: { status: number; schema?: unknown; headers?: unknown; cookies?: unknown },
	method: HttpMethod | undefined,
	owned: OwnedHeaders,
): string | undefined {
	const { status } = outcome;

	if (status < 200) {
		return `declares status ${status}. Informational (1xx) statuses cannot be terminal outcomes; use a status from 200 to 599.`;
	}

	if (outcome.schema && isBodylessStatus(status)) {
		return `declares a schema for status ${status}, which has no body. Remove \`schema\`.`;
	}

	if (outcome.schema && method === "head") {
		return "declares a schema, but HEAD responses have no body. Remove `schema`.";
	}

	if (status === 304 && method && method !== "get" && method !== "head") {
		return `declares status 304, which is valid only for GET and HEAD routes.`;
	}

	if (outcome.headers !== undefined) {
		const problem = headerDeclarationProblem(outcome.headers, owned);

		if (problem) {
			return problem;
		}
	}

	if (outcome.cookies !== undefined) {
		return cookieDeclarationProblem(outcome.cookies);
	}

	return undefined;
}

/**
 * Rejects middleware that provides `ctx.services`, `ctx.signal`, `ctx.requestId`, `ctx.correlationId`, or
 * `ctx.logger`, which Routa reserves, or `ctx.auth` when authentication is configured. TypeScript
 * and `routa check` report the same rules; this covers contracts typed through `any`.
 */
function assertReservedContext(
	contract: RuntimeRouteContract,
	label: string,
	authenticated: boolean,
): void {
	const reserved = Object.entries({
		...reservedContext,
		...(authenticated && { auth: reservedAuthContext }),
	});

	for (const [index, item] of (contract.middleware ?? []).entries()) {
		for (const [key, { reason, advice }] of reserved) {
			if (item.provides && Object.hasOwn(item.provides, key)) {
				throw new Error(
					`middleware[${index}] on ${label} provides ctx.${key}, which Routa reserves for ${reason}. ${advice}`,
				);
			}
		}
	}
}

/** Orders a route's request-scoped factories as they run: route file, then method. */
function requestScopes(services: RouteServices | undefined, label: string): RequestScope[] {
	const { routeFile, method } = services ?? {};
	return [
		...(routeFile ? [{ ...routeFile, label: `route-file services factory for ${label}` }] : []),
		...(method ? [{ ...method, label: `method services factory for ${label}` }] : []),
	];
}

/**
 * Rejects request-scoped services that cannot be combined for one request: a factory placed
 * outside the middleware chain, method services placed before route-file services, or a service
 * name that more than one combined scope declares. Unrelated routes and methods may reuse names.
 */
function assertRouteServices(
	route: HonoRoute<unknown>,
	label: string,
	application: ServiceMapping | undefined,
): void {
	const chain = route.contract.middleware?.length ?? 0;
	const { routeFile, method } = route.services ?? {};

	if ((route.contract as { services?: unknown }).services !== undefined && !method) {
		throw new Error(
			`The contract on ${label} declares services, but the route supplies no method services declaration, so its factory would never run.`,
		);
	}
	const owners = new Map(
		Object.keys(application ?? {}).map((name) => [name, "application services"]),
	);

	for (const [scope, declaration] of [
		["route-file services", routeFile],
		["method services", method],
	] as const) {
		if (!declaration) {
			continue;
		}

		if (
			!Number.isInteger(declaration.after)
			|| declaration.after < 0
			|| declaration.after > chain
		) {
			throw new Error(
				`The ${scope} on ${label} run after ${declaration.after} middleware, but the route has ${chain}.`,
			);
		}

		for (const name of declaration.names) {
			const owner = owners.get(name);

			if (owner) {
				throw new Error(
					`Service "${name}" on ${label} is declared by ${owner} and by ${scope}. Services combined for one request need distinct names.`,
				);
			}

			owners.set(name, scope);
		}
	}

	if (routeFile && method && method.after < routeFile.after) {
		throw new Error(`The method services on ${label} cannot run before its route-file services.`);
	}
}

/**
 * Ensures every outcome that can end a route has its own name: route outcomes and the rejects of
 * every middleware in its chain. The handler result names its outcome, so two producers sharing a
 * name would leave Routa to choose one.
 *
 * @param contract - The route contract whose outcome names are checked
 * @param path - The route path, used in the error message
 * @param method - The HTTP method, used in the error message
 */
function assertUniqueOutcomeNames(
	contract: RuntimeRouteContract,
	path: string,
	method: string,
	authentication: RouteAuthentication | undefined,
): void {
	const seen = new Map<string, string>(
		Object.keys(contract.responses).map((type) => [type, "the route"]),
	);
	// Routa owns the authentication outcomes. Every requireAuth guard shares one.
	for (const type of authentication?.outcomes ?? []) {
		const previous = seen.get(type);

		if (previous) {
			throw new Error(
				`Outcome "${type}" on ${method} ${path} is declared by ${previous} and by Routa authentication. Give each outcome its own name.`,
			);
		}

		seen.set(type, "Routa authentication");
	}

	const rejections = new Map<string, unknown>();
	for (const [index, item] of (contract.middleware ?? []).entries()) {
		const label = `middleware[${index}]`;

		if (isAuthenticationGuard(item)) {
			continue;
		}

		for (const [type, declaration] of Object.entries(item.rejects ?? {})) {
			if (declaration && rejections.get(type) === declaration) {
				continue;
			}
			rejections.set(type, declaration);
			const previous = seen.get(type);

			if (previous) {
				throw new Error(
					`Outcome "${type}" on ${method} ${path} is declared by ${previous} and by ${label}. Give each outcome its own name.`,
				);
			}

			seen.set(type, label);
		}
	}
}

/** A path with every parameter name removed: `/users/:id` and `/users/:userId` share `/users/:`. */
function pathShape(path: string): string {
	return path
		.split("/")
		.map((segment) => (segment.startsWith(":") ? ":" : segment))
		.join("/");
}

/**
 * Orders path shapes so the one with a static segment where the other has a parameter comes
 * first. Shapes that agree segment by segment put the shorter first, then compare as text, so
 * the order is total and the same whatever other routes exist.
 */
function compareShapes(left: string, right: string): number {
	const leftSegments = left.split("/");
	const rightSegments = right.split("/");

	for (let index = 0; index < Math.min(leftSegments.length, rightSegments.length); index++) {
		const difference = Number(leftSegments[index] === ":") - Number(rightSegments[index] === ":");

		if (difference !== 0) {
			return difference;
		}
	}

	return leftSegments.length - rightSegments.length || compareText(left, right);
}

function compareText(left: string, right: string): number {
	return Number(left > right) - Number(left < right);
}

/** Keep the normal identity and response logging boundary, with no application routes. */
export function stoppingResponder(options: SettledOptions) {
	const app = new Hono();
	identifyRequests(app, options.logger, options.correlationHeader, undefined);
	app.all("*", () => {
		const response = stoppingResponse();
		response.headers.set("connection", "close");
		return response;
	});
	return app;
}
