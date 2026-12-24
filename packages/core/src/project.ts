import {
	guardRequirement,
	isAuthenticationGuard,
	type RuntimeAuthentication,
} from "./authentication.js";
import type { HonoRoute, RoutaApplication } from "./hono.js";
import type { RequestErrorReporter, RoutaConfig } from "./index.js";
import { createLogger, type RoutaLogger } from "./logger.js";
import type { ApplicationServicesDeclaration } from "./services.js";
import { type SettledOptions, settleOptions } from "./settled-options.js";

/**
 * Imports one of a project's modules by its path from the project root, such as `src/routa.ts`
 * or `.routa/routes.gen.ts`. Production uses the generated `.routa/app.gen.ts`. Tests load modules
 * through the generated `.routa/testing.gen.ts`.
 */
export type ProjectModuleLoader = (file: string) => Promise<unknown>;

/**
 * Factories that replace the declared ones before construction, as `createTestApp` accepts them:
 * the application's in `services`, a route file's in `routes[path].services`, and a method's in
 * `routes[path].methods[method].services`. A replaced scope's original factory never runs.
 */
export type ServiceReplacements = {
	/** Complete replacement for the configured loader output. */
	readonly env?: object;
	readonly services?: unknown;
	readonly routes?: Readonly<
		Record<
			string,
			{
				readonly services?: unknown;
				readonly methods?: Readonly<Record<string, { readonly services?: unknown }>>;
			}
		>
	>;
};

export type CreateProjectApplicationOptions = {
	/** The explicit runtime command mode. */
	runtimeMode: "dev" | "start";
	replacements?: ServiceReplacements;
	/**
	 * Reports request failures when `src/routa.ts` sets no `onRequestError`. `routa dev` passes
	 * one that prints each error to the terminal.
	 */
	defaultOnRequestError?: RequestErrorReporter;
};

/** A project's application instance, with the configuration and logger it was built from. */
export type ProjectApplication = {
	application: RoutaApplication;
	config: RoutaConfig;
	logger: RoutaLogger | undefined;
	routes: readonly HonoRoute[];
};

type ServiceNamesMetadata = { readonly names: readonly string[] };

type MiddlewareReference = {
	readonly file: string;
	readonly name: string;
	/** On a principal guard. */
	readonly requiresPrincipal?: boolean;
	readonly permissions?: readonly string[];
	readonly rejects?: readonly { readonly type: string; readonly status: number }[];
	/** On a `requireAuth` guard, with the schemes it allows. */
	readonly authentication?: { readonly schemes: readonly string[] };
};

/** The parts of a `routaRoutes` entry that building the application reads. */
type RouteMetadata = {
	readonly file: string;
	readonly path: string;
	readonly methods: readonly string[];
	readonly middleware?: readonly MiddlewareReference[];
	readonly methodMiddleware?: Readonly<Record<string, readonly MiddlewareReference[]>>;
	/**
	 * Every folder `middleware.ts` on the route's path, including those with no listed export.
	 * Generated only when the project configures authentication.
	 */
	readonly middlewareFiles?: readonly string[];
	readonly services?: {
		readonly routeFile?: ServiceNamesMetadata;
		readonly methods?: Readonly<Record<string, ServiceNamesMetadata>>;
	};
};

type MetadataModule = {
	routaRoutes: readonly RouteMetadata[];
	routaApplicationServices?: readonly string[];
	routaAuthenticationSchemes?: readonly string[];
	routaMultipleCredentials?: string;
	/** The lowercase correlation header, generated only when `src/routa.ts` turns correlation on. */
	routaCorrelationHeader?: string;
};

type Middleware = NonNullable<HonoRoute["contract"]["middleware"]>[number];

type RouteModule = {
	default?: Record<string, HonoRoute["contract"]> & {
		middleware?: readonly Middleware[];
		services?: unknown;
	};
};

/** A project's routes and configuration, loaded and checked against its generated metadata. */
export type LoadedProject = {
	readonly config: RoutaConfig;
	/** The logger `src/routa.ts` configures, or `undefined` when it sets `logger: false`. */
	readonly logger: RoutaLogger | undefined;
	readonly routes: readonly HonoRoute[];
	readonly settled: SettledOptions;
	readonly services: ApplicationServicesDeclaration | undefined;
};

export function projectLogger(config: RoutaConfig) {
	// Read once, so the logger checked here is the one the application uses. An omitted logger is
	// the JSON console logger at info; `false` leaves the application's loggers as no-ops without
	// touching any logger the project shares elsewhere. Any other value, `null` included, goes to
	// settleOptions as written, which rejects it unless createLogger created it.
	const configured = config.logger;
	const logger =
		configured === false ? undefined : configured === undefined ? createLogger() : configured;
	return logger;
}

/**
 * Loads a project's generated metadata, `src/routa.ts`, its route modules, and their middleware,
 * and settles its configuration once, checked against the metadata, before any service is built.
 */
export async function loadProject(
	load: ProjectModuleLoader,
	options: CreateProjectApplicationOptions,
	definition?: Pick<LoadedProject, "config" | "logger"> & { onInvalidExport(file: string): void },
): Promise<LoadedProject> {
	const metadata = (await load(".routa/routes.gen.ts")) as MetadataModule;
	const replacements = options.replacements ?? {};
	assertReplacements(replacements, metadata);
	// The metadata declares schemes exactly when src/routa.ts configures authentication, which
	// assertAuthenticationMetadata confirms. Without it, no guard can run, so none is checked.
	const routes = await loadRoutes(load, metadata.routaRoutes, replacements, {
		authenticationSchemes: metadata.routaAuthenticationSchemes,
		onInvalidExport: definition?.onInvalidExport,
	});
	const config =
		definition?.config ?? ((await load("src/routa.ts")) as { default?: RoutaConfig }).default ?? {};
	const logger = definition ? definition.logger : projectLogger(config);
	// Read once, like every option below: only an omitted reporter falls back to the default, so
	// settleOptions still rejects one that is not a function.
	const reporter = config.onRequestError;
	// Each option is read once here, so what the metadata checks below compare is what requests use.
	const settled = settleOptions(
		{
			runtimeMode: options.runtimeMode,
			authentication: config.authentication,
			correlation: config.correlation,
			lifecycleHeaders: config.lifecycleHeaders,
			logger,
			onRequestError: reporter === undefined ? options.defaultOnRequestError : reporter,
			responseValidation: config.responseValidation,
		},
		{ where: "src/routa.ts configures", turnOff: "Set logger: false to turn logging off." },
	);
	const services = pairServices(config.services, metadata.routaApplicationServices, {
		file: "src/routa.ts",
		scope: "application services",
		declare: "Declare services in the createRouta object with defineServices<Contract>()",
		replacement: replacements.services,
	});
	assertAuthenticationMetadata(settled.authentication, metadata);
	assertCorrelationMetadata(settled.correlationHeader, metadata);

	return {
		config,
		logger,
		routes,
		settled,
		services: services as ApplicationServicesDeclaration | undefined,
	};
}

/**
 * Checks that `src/routa.ts` configures the authentication schemes `routa generate` read, in the
 * same priority order and multiple-credential mode, so types, OpenAPI, and the running
 * application describe one contract.
 *
 * @throws When only one side declares authentication, the configuration is invalid, or their
 *   scheme names, priority, or multiple-credential mode differ
 */
function assertAuthenticationMetadata(
	runtime: RuntimeAuthentication | undefined,
	metadata: MetadataModule,
): void {
	const generated = metadata.routaAuthenticationSchemes;

	if (runtime === undefined) {
		if (generated) {
			throw new Error(
				".routa/routes.gen.ts declares authentication schemes, but src/routa.ts configures no authentication. Run routa generate.",
			);
		}

		return;
	}

	if (!generated) {
		throw new Error(
			"src/routa.ts configures authentication that routa generate could not read from source. Write authentication as a literal in the createRouta object, then run routa generate.",
		);
	}

	const configured = runtime.schemes.map((scheme) => scheme.name);
	const quoted = (names: readonly string[]) => names.map((name) => JSON.stringify(name)).join(", ");

	if (quoted(configured) !== quoted(generated)) {
		throw new Error(
			`src/routa.ts configures authentication schemes ${quoted(configured)}, but .routa/routes.gen.ts declares ${quoted(generated)}. Run routa generate.`,
		);
	}

	if (runtime.multipleCredentials !== metadata.routaMultipleCredentials) {
		throw new Error(
			`src/routa.ts configures multipleCredentials ${JSON.stringify(runtime.multipleCredentials)}, but .routa/routes.gen.ts declares ${JSON.stringify(metadata.routaMultipleCredentials)}. Run routa generate.`,
		);
	}
}

/**
 * Checks that `src/routa.ts` reads correlation from the header `routa generate` read, so generated
 * OpenAPI documents the header the running application echoes.
 *
 * @param configured - The lowercase header `src/routa.ts` configures, already validated
 * @throws When it and the generated metadata disagree
 */
function assertCorrelationMetadata(configured: string | undefined, metadata: MetadataModule): void {
	const generated = metadata.routaCorrelationHeader;

	if (configured === generated) {
		return;
	}

	if (configured === undefined) {
		throw new Error(
			`.routa/routes.gen.ts declares correlation header ${generated}, but src/routa.ts configures no correlation. Run routa generate.`,
		);
	}

	throw new Error(
		generated === undefined
			? `src/routa.ts reads correlation from ${configured}, but .routa/routes.gen.ts declares no correlation header. Write correlation as a literal in the createRouta object, then run routa generate.`
			: `src/routa.ts reads correlation from ${configured}, but .routa/routes.gen.ts declares ${generated}. Run routa generate.`,
	);
}

/**
 * Rejects replacements for scopes the generated metadata does not declare, before any module
 * loads or factory runs. TypeScript reports the same mistakes in a generated test application.
 */
function assertReplacements(replacements: ServiceReplacements, metadata: MetadataModule): void {
	const replace = (label: string, factory: unknown, names: readonly string[] | undefined) => {
		if (factory === undefined) {
			return;
		}

		if (!names) {
			throw new TypeError(`Cannot replace services for ${label}: it declares none.`);
		}

		if (typeof factory !== "function") {
			throw new TypeError(`The replacement services for ${label} must be a factory.`);
		}
	};

	replace("the application", replacements.services, metadata.routaApplicationServices);

	for (const [path, route] of replacementEntries(replacements.routes, "routes")) {
		const declared = metadata.routaRoutes.find((item) => item.path === path);

		if (!declared) {
			throw new TypeError(`Cannot replace services for ${path}: no route file declares it.`);
		}

		assertKeys(route, ["services", "methods"], `routes[${JSON.stringify(path)}]`);
		replace(`route file ${path}`, route.services, declared.services?.routeFile?.names);

		for (const [method, scope] of replacementEntries(
			route.methods,
			`routes[${JSON.stringify(path)}].methods`,
		)) {
			const label = `${method.toUpperCase()} ${path}`;
			assertKeys(scope, ["services"], `routes[${JSON.stringify(path)}].methods.${method}`);

			if (method !== method.toLowerCase() || !declared.methods.includes(method.toUpperCase())) {
				throw new TypeError(
					`Cannot replace services for ${label}: the route file declares no such method.`,
				);
			}

			replace(label, scope.services, declared.services?.methods?.[method]?.names);
		}
	}
}

/** Rejects a replacement entry that is not an object or holds a key Routa does not read. */
/** The entries of an optional replacement container, which must be a plain object when given. */
function replacementEntries<T>(
	value: Readonly<Record<string, T>> | undefined,
	label: string,
): Array<[string, T]> {
	if (value === undefined) {
		return [];
	}

	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TypeError(`The replacement at ${label} must be an object.`);
	}

	return Object.entries(value);
}

function assertKeys(value: unknown, keys: readonly string[], label: string): void {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new TypeError(`The replacement at ${label} must be an object.`);
	}

	const unexpected = Object.keys(value).filter((key) => !keys.includes(key));

	if (unexpected.length > 0) {
		throw new TypeError(
			`The replacement at ${label} accepts only ${keys.join(" and ")}, received ${unexpected.map((key) => JSON.stringify(key)).join(", ")}.`,
		);
	}
}

/**
 * Pairs a configured services factory with the names `routa generate` read for its contract. A
 * replacement takes the factory's place, so the configured factory is checked but never called.
 *
 * @param where - The module that configures the factory, the scope's name in messages, how to
 *   declare it, and the factory that replaces it
 * @throws When only one side declares the services, or `services` is not a function
 */
function pairServices(
	factory: unknown,
	names: readonly string[] | undefined,
	where: { file: string; scope: string; declare: string; replacement?: unknown },
): { factory: (context: never) => unknown; names: readonly string[] } | undefined {
	if (factory === undefined) {
		if (names) {
			throw new Error(
				`.routa/routes.gen.ts declares ${where.scope}, but ${where.file} configures none. Run routa generate.`,
			);
		}

		return undefined;
	}

	const configured = where.scope === "application services" ? "services" : where.scope;

	if (typeof factory !== "function") {
		throw new TypeError(
			`${where.file} configures ${configured} that are not a factory. ${where.declare}.`,
		);
	}

	if (!names) {
		throw new Error(
			`${where.file} configures ${configured} that routa generate could not read from source, so Routa cannot check them. ${where.declare}, then run routa generate.`,
		);
	}

	return {
		factory: (where.replacement ?? factory) as (context: never) => unknown,
		names,
	};
}

/**
 * Assembles the Hono route list: each route module's method contracts, with the filesystem,
 * route-file, and method middleware chained in order and each scope's services paired.
 *
 * @param options - The schemes the metadata declares. Folder guards are checked only when it
 *   declares some, because no guard can run without authentication.
 * @throws If a route file does not export a default route config or is missing a method contract
 */
async function loadRoutes(
	load: ProjectModuleLoader,
	metadata: readonly RouteMetadata[],
	replacements: ServiceReplacements,
	options: {
		readonly authenticationSchemes: readonly string[] | undefined;
		readonly onInvalidExport: ((file: string) => void) | undefined;
	},
): Promise<HonoRoute[]> {
	const routes: HonoRoute[] = [];

	for (const route of metadata) {
		const routeConfig = ((await load(route.file)) as RouteModule).default;

		if (!routeConfig) {
			options.onInvalidExport?.(route.file);
			throw new Error(`Route file ${route.file} does not export a default route config.`);
		}

		const replaced = replacements.routes?.[route.path];
		const routeFileServices = pairServices(routeConfig.services, route.services?.routeFile?.names, {
			file: route.file,
			scope: "route-file services",
			declare: "Declare them on the route root with defineServices<Contract>()",
			replacement: replaced?.services,
		});

		for (const method of route.methods) {
			const key = method.toLowerCase();
			const contract = routeConfig[key];

			if (!contract) {
				options.onInvalidExport?.(route.file);
				throw new Error(`Route file ${route.file} is missing ${method} contract.`);
			}

			// Metadata is loaded from a generated file, so guard shapes written
			// by older generators that omitted middleware fields.
			const chainMetadata = route.methodMiddleware?.[key] ?? route.middleware ?? [];
			const fileMiddleware = await loadFileMiddleware(
				load,
				route.file,
				chainMetadata,
				options.onInvalidExport,
			);
			const routeMiddleware = routeConfig.middleware ?? [];
			if (options.authenticationSchemes) {
				await assertFolderGuardsListed(load, route, chainMetadata, options.onInvalidExport);
			}
			assertRouteMiddlewarePresent(
				[...routeMiddleware, ...(contract.middleware ?? [])],
				chainMetadata.filter((item) => item.file === route.file),
				options.authenticationSchemes ?? [],
				`${method} ${route.path} in ${route.file}`,
				() => options.onInvalidExport?.(route.file),
			);
			const middleware = [...fileMiddleware, ...routeMiddleware, ...(contract.middleware ?? [])];
			const methodServices = pairServices(
				contract.services,
				route.services?.methods?.[key]?.names,
				{
					file: route.file,
					scope: `${method} services`,
					declare: `Declare them on the inline createRoute for ${method} with defineServices<Contract>()`,
					replacement: replaced?.methods?.[key]?.services,
				},
			);

			routes.push({
				method: key as HonoRoute["method"],
				path: route.path,
				contract: { ...contract, middleware },
				// The metadata lists the same chain in the same order unless it is stale, when
				// messages fall back to positions instead of naming the wrong middleware.
				...(chainMetadata.length === middleware.length && {
					middlewareNames: chainMetadata.map((item) => item.name),
				}),
				...((routeFileServices || methodServices) && {
					services: <NonNullable<HonoRoute["services"]>>{
						// The route file's factory follows the filesystem middleware; the method's also
						// follows the route file's own.
						routeFile: routeFileServices && { ...routeFileServices, after: fileMiddleware.length },
						method: methodServices && {
							...methodServices,
							after: fileMiddleware.length + routeMiddleware.length,
						},
					},
				}),
			});
		}
	}

	return routes;
}

/**
 * Refuses a folder `middleware.ts` export that is a `requireAuth` guard the route's chain does not
 * list. Routa runs only listed exports, so such a guard would never run and leave the routes below
 * public: `routa generate` could not read it, or the metadata is older than the source.
 *
 * @throws When the metadata lists no folder middleware files, or a guard is missing from the chain
 */
async function assertFolderGuardsListed(
	load: ProjectModuleLoader,
	route: RouteMetadata,
	chain: readonly MiddlewareReference[],
	onInvalidExport?: (file: string) => void,
): Promise<void> {
	if (!route.middlewareFiles) {
		throw new Error(
			`.routa/routes.gen.ts lists no folder middleware files for ${route.file}, so Routa cannot check them for requireAuth() guards. Run routa generate.`,
		);
	}

	for (const file of route.middlewareFiles) {
		const module = (await load(file)) as Record<string, unknown>;

		for (const [name, value] of Object.entries(module)) {
			if (
				typeof value === "object"
				&& value !== null
				&& (isAuthenticationGuard(value)
					|| ("requiresPrincipal" in value
						&& value.requiresPrincipal === true
						&& "run" in value
						&& typeof value.run === "function"))
				&& !chain.some((item) => item.file === file && item.name === name)
			) {
				onInvalidExport?.(file);
				if (!isAuthenticationGuard(value)) {
					throw new Error(
						`${file} exports ${name}, a principal guard absent from .routa/routes.gen.ts. Export it by name with export const, declared directly, and run routa generate.`,
					);
				}
				const declared = name === "default" ? "signedIn" : name;
				throw new Error(
					`${file} exports ${name}, a requireAuth() guard .routa/routes.gen.ts does not list, so it would not run and the routes below would be public. Write it as export const ${declared} = requireAuth({ ... }), or re-export a const declared that way, then run routa generate.`,
				);
			}
		}
	}
}

/**
 * Refuses a route whose own middleware no longer holds everything the metadata lists, in order.
 * `routa generate` reads a middleware list where it is declared, so application code that changes
 * the list afterwards would serve the route without middleware its contract and OpenAPI declare.
 * Middleware the metadata does not list is allowed.
 *
 * Middleware is recognized by its rejections, permissions and principal requirement, so another
 * one that declares the same counts as the listed one.
 *
 * @param live - The route-level then method-level middleware the runtime will register
 * @param listed - The same part of the chain, as the metadata lists it
 * @param schemes - Every configured scheme, which a `requireAuth` without its own list accepts
 * @throws When listed middleware is missing, moved, or accepts a scheme the metadata does not list
 */
function assertRouteMiddlewarePresent(
	live: readonly Middleware[],
	listed: readonly MiddlewareReference[],
	schemes: readonly string[],
	label: string,
	onMissing: () => void,
): void {
	const matches = (item: MiddlewareReference, candidate: Middleware): boolean => {
		if (item.authentication) {
			if (!isAuthenticationGuard(candidate)) return false;
			const requirement = guardRequirement(candidate, `A guard on ${label}`);
			const allowed = item.authentication.schemes;
			return (requirement === "any" ? schemes : requirement).every((name) =>
				allowed.includes(name),
			);
		}
		const permissions = candidate.openapi?.permissions ?? [];
		return (
			(!item.requiresPrincipal || candidate.requiresPrincipal === true)
			&& (item.permissions ?? []).every((permission) => permissions.includes(permission))
			&& (item.rejects ?? []).every(
				({ type, status }) => candidate.rejects?.[type]?.status === status,
			)
		);
	};
	let next = 0;

	for (const item of listed) {
		while (next < live.length && !matches(item, live[next]!)) next++;

		if (next === live.length) {
			onMissing();
			throw new Error(
				`${label} does not run ${item.name} as .routa/routes.gen.ts lists it, so the route would not enforce what its contract declares. Do not change a middleware list after declaring it. If the source changed, run routa generate.`,
			);
		}

		next++;
	}
}

/**
 * Loads the filesystem middleware a route's metadata lists.
 *
 * @param routeFile - The current route file, whose own middleware the route config already holds
 */
async function loadFileMiddleware(
	load: ProjectModuleLoader,
	routeFile: string,
	metadata: readonly MiddlewareReference[],
	onInvalidExport?: (file: string) => void,
): Promise<Middleware[]> {
	const middleware: Middleware[] = [];

	for (const item of metadata) {
		// Invariant: route-local middleware is already applied via
		// `routeConfig.middleware` / `contract.middleware` in `loadRoutes`.
		// Skip `item.file === routeFile` so those contracts are not imported
		// and stacked a second time.
		if (item.file === routeFile) {
			continue;
		}

		const module = (await load(item.file)) as Record<string, unknown>;
		const contract = module[item.name];

		if (
			!contract
			|| typeof contract !== "object"
			|| Array.isArray(contract)
			|| typeof (contract as { run?: unknown }).run !== "function"
		) {
			onInvalidExport?.(item.file);
			throw new Error(`Middleware ${item.name} was not exported by ${item.file}.`);
		}

		middleware.push(contract as Middleware);
	}

	return middleware;
}
