import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";
import {
	type ApplicationServicesDeclaration,
	createApplication,
	createHonoApp,
	type HonoRoute,
} from "./hono.js";
import {
	type AnyMiddlewareContract,
	type ApplicationServicesFactory,
	createMiddleware,
	createRoute,
	defineServices,
} from "./index.js";
import { createLogger, type RoutaLogEvent } from "./logger.js";

/** Type fixtures: compiled, never run. */
function typesOnly(_check: () => void): void {}

const servicesRoute = (run: (ctx: Record<string, unknown>) => unknown): HonoRoute => ({
	method: "get",
	path: "/services",
	contract: createRoute({
		responses: { ok: { status: 200, schema: z.unknown() } },
		run: ({ ctx }) => ({ type: "ok", data: run(ctx as Record<string, unknown>) }),
	}),
});

const declaration = (
	names: readonly string[],
	factory: ApplicationServicesFactory<any>,
): ApplicationServicesDeclaration => ({ names, factory });

const get = (app: { fetch: (request: Request) => Promise<Response> }) =>
	app.fetch(new Request("http://localhost/services"));

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve = () => {};
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

describe("application services (runtime)", () => {
	it("leaves ctx.services absent when no services are configured", async () => {
		const app = await createApplication([servicesRoute((ctx) => "services" in ctx)]);

		expect(await (await get(app)).json()).toBe(false);
		await app.dispose();
	});

	it("runs a sync or async factory once per application, before any request", async () => {
		for (const sync of [true, false]) {
			let constructed = 0;
			const factory = () => {
				constructed += 1;
				const services = { counter: { value: constructed } };
				return sync ? services : Promise.resolve(services);
			};
			const app = await createApplication(
				[servicesRoute((ctx) => (ctx.services as { counter: { value: number } }).counter.value)],
				{ services: declaration(["counter"], factory) },
			);

			expect(constructed).toBe(1);
			expect(await (await get(app)).json()).toBe(1);
			expect(await (await get(app)).json()).toBe(1);
			expect(constructed).toBe(1);
			await app.dispose();
		}
	});

	it("gives each application instance its own services", async () => {
		let constructed = 0;
		const services = declaration(["store"], () => ({ store: { id: ++constructed } }));
		const route = servicesRoute((ctx) => (ctx.services as { store: { id: number } }).store.id);
		const first = await createApplication([route], { services });
		const second = await createApplication([route], { services });

		expect(await (await get(first)).json()).toBe(1);
		expect(await (await get(second)).json()).toBe(2);
		await Promise.all([first.dispose(), second.dispose()]);
	});

	it("shares one instance between services a factory wires together", async () => {
		class Clock {
			now() {
				return 42;
			}
		}
		class Audit {
			constructor(readonly clock: Clock) {}
		}
		const app = await createApplication(
			[
				servicesRoute((ctx) => {
					const services = ctx.services as { clock: Clock; audit: Audit };
					return services.audit.clock === services.clock;
				}),
			],
			{
				services: declaration(["audit", "clock"], () => {
					const clock = new Clock();
					return { clock, audit: new Audit(clock) };
				}),
			},
		);

		expect(await (await get(app)).json()).toBe(true);
		await app.dispose();
	});

	it("passes the configured logger and onCleanup to the factory", async () => {
		const events: RoutaLogEvent[] = [];
		const logger = createLogger({ sink: (event) => events.push(event) });
		const app = await createApplication([], {
			logger,
			services: declaration([], ({ logger: factoryLogger, onCleanup }) => {
				factoryLogger.info("services.ready", "Services ready.");
				expect(typeof onCleanup).toBe("function");
				return {};
			}),
		});

		expect(events.map((event) => event.event)).toEqual(["services.ready"]);
		await app.dispose();
	});

	it("freezes the mapping without freezing the services", async () => {
		const counter = { hits: 0 };
		const app = await createApplication(
			[
				servicesRoute((ctx) => {
					const services = ctx.services as { counter: typeof counter };
					services.counter.hits += 1;
					return {
						frozen: Object.isFrozen(services),
						replaced: Reflect.set(services, "counter", { hits: 99 }),
						hits: services.counter.hits,
					};
				}),
			],
			{ services: declaration(["counter"], () => ({ counter })) },
		);

		expect(await (await get(app)).json()).toEqual({ frozen: true, replaced: false, hits: 1 });
		expect(counter.hits).toBe(1);
		await app.dispose();
	});

	it("rejects a mapping whose names differ from the contract, after running its cleanup", async () => {
		for (const [services, message] of [
			[{ clock: 1 }, 'missing "store"'],
			[{ clock: 1, store: 2, extra: 3 }, 'unexpected "extra"'],
			[
				Object.defineProperty({ clock: 1, store: 2 }, "hidden", { value: 3, enumerable: false }),
				'unexpected "hidden"',
			],
			[null, "received null"],
			[[1], "received an array"],
		] as const) {
			let cleaned = 0;
			const failure = createApplication([], {
				services: declaration(["clock", "store"], ({ onCleanup }) => {
					onCleanup(() => {
						cleaned += 1;
					});
					return services;
				}),
			});

			await expect(failure).rejects.toThrow(message);
			expect(cleaned).toBe(1);
		}
	});

	it("checks the result against the names declared before the factory ran", async () => {
		const names = ["clock"];
		const services = declaration(names, () => {
			names.splice(0, 1, "other");
			return { other: 1 };
		});
		await expect(createApplication([], { services })).rejects.toThrow(
			'missing "clock"; unexpected "other"',
		);
		const replaced = declaration(["clock"], () => {
			(replaced as { names: readonly string[] }).names = ["other"];
			return { other: 1 };
		});
		await expect(createApplication([], { services: replaced })).rejects.toThrow(
			'missing "clock"; unexpected "other"',
		);
	});

	it("does not validate service members at runtime", async () => {
		const app = await createApplication(
			[servicesRoute((ctx) => typeof (ctx.services as { clock: unknown }).clock)],
			{ services: declaration(["clock"], () => ({ clock: "not a clock" })) },
		);

		expect(await (await get(app)).json()).toBe("string");
		await app.dispose();
	});
});

describe("application service cleanup", () => {
	it("releases resources in reverse registration order on dispose", async () => {
		const released: string[] = [];
		const app = await createApplication([], {
			services: declaration(["cache", "db"], async ({ onCleanup }) => {
				await Promise.resolve();
				onCleanup(() => {
					released.push("db");
				});
				onCleanup(async () => {
					await Promise.resolve();
					released.push("cache");
				});
				return { db: {}, cache: {} };
			}),
		});

		expect(released).toEqual([]);
		await app.dispose();
		expect(released).toEqual(["cache", "db"]);
	});

	it("releases what a failing factory acquired and keeps the factory error primary", async () => {
		const events: RoutaLogEvent[] = [];
		const released: string[] = [];
		const primary = new Error("cache unavailable");
		const failure = createApplication([], {
			logger: createLogger({ sink: (event) => events.push(event) }),
			services: declaration(["cache", "db"], async ({ onCleanup }) => {
				onCleanup(() => {
					released.push("db");
				});
				onCleanup(() => {
					throw new Error("db close failed");
				});
				onCleanup(() => {
					released.push("pool");
				});
				throw primary;
			}),
		});

		await expect(failure).rejects.toBe(primary);
		expect(released).toEqual(["pool", "db"]);
		// How many callbacks failed, and no error's message, name, or stack.
		expect(events).toMatchObject([
			{ event: "services.cleanup_failed", level: "error", data: { failureCount: 1 } },
		]);
		expect(events[0]?.data).toEqual({ failureCount: 1 });
		expect(JSON.stringify(events)).not.toMatch(/db close failed|Error|at /);
	});

	it("keeps the factory error primary when logging the cleanup failure throws", async () => {
		const primary = new Error("cache unavailable");
		const failure = createApplication([], {
			logger: createLogger({
				sink: () => {
					throw new Error("log sink down");
				},
			}),
			services: declaration(["cache"], ({ onCleanup }) => {
				onCleanup(() => {
					throw new Error("cache close failed");
				});
				throw primary;
			}),
		});

		await expect(failure).rejects.toBe(primary);
	});

	it("never retries a failing factory", async () => {
		let attempts = 0;
		const failure = createApplication([], {
			services: declaration(["db"], () => {
				attempts += 1;
				throw new Error("db unavailable");
			}),
		});

		await expect(failure).rejects.toThrow("db unavailable");
		expect(attempts).toBe(1);
	});

	it("releases the services when route registration fails", async () => {
		let released = 0;
		const failure = createApplication(
			[
				{
					method: "get",
					path: "/broken",
					contract: { responses: { ok: { status: 100 } }, run: () => ({ type: "ok" }) },
				},
			],
			{
				services: declaration(["db"], ({ onCleanup }) => {
					onCleanup(() => {
						released += 1;
					});
					return { db: {} };
				}),
			},
		);

		await expect(failure).rejects.toThrow("Informational (1xx)");
		expect(released).toBe(1);
	});

	it("attempts every callback and rejects dispose with all cleanup failures", async () => {
		const released: string[] = [];
		const app = await createApplication([], {
			services: declaration([], ({ onCleanup }) => {
				onCleanup(() => {
					released.push("first");
				});
				onCleanup(() => Promise.reject(new Error("second failed")));
				onCleanup(() => {
					throw new Error("third failed");
				});
				return {};
			}),
		});

		const disposal = app.dispose();

		await expect(disposal).rejects.toBeInstanceOf(AggregateError);
		await expect(disposal).rejects.toMatchObject({
			errors: [{ message: "third failed" }, { message: "second failed" }],
		});
		expect(released).toEqual(["first"]);
	});

	it("shares one disposal between repeated and concurrent calls", async () => {
		let released = 0;
		const app = await createApplication([], {
			services: declaration([], ({ onCleanup }) => {
				onCleanup(() => {
					released += 1;
					throw new Error("close failed");
				});
				return {};
			}),
		});

		const first = app.dispose();
		const second = app.dispose();

		expect(second).toBe(first);
		await expect(first).rejects.toBeInstanceOf(AggregateError);
		expect(app.dispose()).toBe(first);
		await expect(app.dispose()).rejects.toBeInstanceOf(AggregateError);
		expect(released).toBe(1);
	});

	it("releases cleanup registered while draining and refuses it once cleanup started", async () => {
		const released: string[] = [];
		let register: ((callback: () => void) => void) | undefined;
		const app = await createApplication([], {
			services: declaration([], ({ onCleanup }) => {
				register = onCleanup;
				return {};
			}),
		});

		const disposal = app.dispose();
		register?.(() => {
			released.push("acquired while draining");
		});
		await disposal;

		expect(released).toEqual(["acquired while draining"]);
		expect(() => register?.(() => {})).toThrow("onCleanup() was called after cleanup started");
	});

	it("drains accepted requests before releasing services and rejects new ones", async () => {
		const order: string[] = [];
		const gate = deferred();
		const app = await createApplication(
			[
				{
					method: "get",
					path: "/slow",
					contract: createRoute({
						responses: { ok: { status: 200, schema: z.string() } },
						run: async () => {
							await gate.promise;
							order.push("request settled");
							return { type: "ok", data: "done" };
						},
					}),
				},
			],
			{
				services: declaration(["db"], ({ onCleanup }) => {
					onCleanup(() => {
						order.push("services released");
					});
					return { db: {} };
				}),
			},
		);

		const accepted = app.fetch(new Request("http://localhost/slow"));
		let disposed = false;
		const disposal = app.dispose().then(() => {
			disposed = true;
		});

		await expect(app.fetch(new Request("http://localhost/slow"))).rejects.toThrow(
			"accepts no new requests",
		);
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(disposed).toBe(false);
		expect(order).toEqual([]);

		gate.resolve();
		expect(await (await accepted).json()).toBe("done");
		await disposal;
		expect(order).toEqual(["request settled", "services released"]);
	});
});

describe("defineServices (types)", () => {
	it("checks factories against a fixed required contract", () => {
		typesOnly(() => {
			interface Clock {
				now(): number;
			}
			interface AppServices {
				clock: Clock;
				name: string;
			}
			const defineAppServices = defineServices<AppServices>();

			defineAppServices(() => ({ clock: { now: () => 1 }, name: "api" }));
			defineAppServices(async ({ logger, onCleanup }) => {
				logger.info("services.start", "Starting.");
				onCleanup(async () => {});
				return { clock: { now: () => 1 }, name: "api" };
			});
			defineServices<AppServices>()(() => ({ clock: { now: () => 1 }, name: "api" }));

			// @ts-expect-error A factory must return every declared service.
			defineAppServices(() => ({ clock: { now: () => 1 } }));
			// @ts-expect-error Each service must satisfy its declared interface.
			defineAppServices(() => ({ clock: { now: () => "1" }, name: "api" }));

			// @ts-expect-error A contract lists required services only.
			defineServices<{ clock?: Clock }>();
			// @ts-expect-error A contract names each service instead of an index signature.
			defineServices<Record<string, Clock>>();
			// @ts-expect-error The contract is required.
			defineServices()(() => ({}));
		});
	});
});

describe("reserved ctx.services (types)", () => {
	it("rejects middleware that provides services or passes them to next()", () => {
		typesOnly(() => {
			createMiddleware({
				provides: {
					// @ts-expect-error ctx.services is reserved for injected services.
					services: z.object({ db: z.string() }),
				},
			});

			const namedProvides = { services: z.object({ db: z.string() }) };
			// @ts-expect-error Named provides bindings are checked too.
			createMiddleware({ provides: namedProvides });

			createMiddleware({
				run: ({ next }) =>
					// @ts-expect-error A next() payload cannot claim services.
					next({ services: { db: "fake" } }),
			});

			createMiddleware({
				run: ({ next }) => {
					const payload = { services: { db: "fake" } };
					// @ts-expect-error Named next() payloads are checked too.
					return next(payload);
				},
			});

			createMiddleware({
				provides: { user: z.string() },
				run: ({ next }) =>
					// @ts-expect-error A next() payload cannot claim services beside provided context.
					next({ user: "u1", services: { db: "fake" } }),
			});

			for (const reserved of [
				createMiddleware({
					provides: {
						// @ts-expect-error ctx.requestId is reserved for the request identity.
						requestId: z.string(),
					},
				}),
				createMiddleware({
					provides: {
						// @ts-expect-error ctx.correlationId is reserved for the correlation ID.
						correlationId: z.string(),
					},
				}),
				createMiddleware({
					provides: {
						// @ts-expect-error ctx.logger is reserved for the request logger.
						logger: z.string(),
					},
				}),
				createMiddleware({
					run: ({ next }) =>
						// @ts-expect-error A next() payload cannot claim the request identity.
						next({ requestId: "r1" }),
				}),
				createMiddleware({
					provides: { user: z.string() },
					run: ({ next }) =>
						// @ts-expect-error Nor beside provided context.
						next({ user: "u1", correlationId: "c1" }),
				}),
			]) {
				void reserved;
			}

			// Middleware reads the identity without requiring it, and cannot assign it.
			createMiddleware({
				run: ({ ctx, next }) => {
					expectType<string>(ctx.requestId);
					expectType<string | undefined>(ctx.correlationId);
					// @ts-expect-error The request identity is readonly.
					ctx.requestId = "forged";
					return next();
				},
			});

			// Ordinary middleware keeps its inference.
			createMiddleware({ run: ({ next }) => next() });
			createMiddleware({ run: ({ next }) => next({ locale: "en" }) });
			createMiddleware({
				provides: { user: z.string() },
				run: ({ next }) => next({ user: "u1" }),
			});
		});
	});
});

describe("middleware service requirements (types)", () => {
	interface Cache {
		get(key: string): string | undefined;
	}
	interface Clock {
		now(): number;
	}
	interface CacheRequirements {
		cache: Cache;
		clock: Clock;
	}

	it("types ctx.services as the requirement interface and keeps the contract's inference", () => {
		typesOnly(() => {
			const defineCacheMiddleware = createMiddleware<CacheRequirements>();

			const withCache = defineCacheMiddleware({
				requiresServices: ["cache", "clock"],
				input: { query: z.object({ key: z.string().transform((key) => key.length) }) },
				provides: { cached: z.string() },
				rejects: { stale: { status: 503, schema: z.object({ at: z.number() }) } },
				run: ({ ctx, input, next }) => {
					expectType<number>(input.query.key);
					expectType<string | undefined>(ctx.services.cache.get("k"));
					expectType<number>(ctx.services.clock.now());
					// @ts-expect-error Callbacks see only the requirement interface.
					void ctx.services.db;
					// @ts-expect-error Service references are readonly.
					ctx.services.cache = { get: () => "replaced" };
					const at = ctx.services.clock.now();
					return at > 0 ? next({ cached: "hit" }) : { type: "stale", data: { at } };
				},
			});
			createMiddleware<CacheRequirements>()({
				requiresServices: ["clock", "cache"],
				requires: ["tenant"],
				run: ({ ctx, next }) => {
					void ctx.tenant;
					// @ts-expect-error Only the required context is visible, as with the direct form.
					void ctx.locale;
					return next();
				},
			});
			createMiddleware({
				requires: ["tenant"],
				run: ({ ctx, next }) => {
					void ctx.tenant;
					// @ts-expect-error Only the required context is visible.
					void ctx.locale;
					return next();
				},
			});

			createRoute({
				middleware: [withCache],
				responses: { ok: { status: 200, schema: z.string() } },
				run: ({ ctx }) => ({ type: "ok", data: ctx.cached }),
			});
			createRoute({
				middleware: [withCache],
				responses: {
					ok: { status: 200, schema: z.string() },
					// @ts-expect-error The helper's rejects still reserve their names.
					stale: { status: 500 },
				},
				run: ({ ctx }) => ({ type: "ok", data: ctx.cached }),
			});
		});
	});

	it("rejects a requiresServices list that differs from the requirement interface", () => {
		typesOnly(() => {
			const defineCacheMiddleware = createMiddleware<CacheRequirements>();

			defineCacheMiddleware({
				// @ts-expect-error Every required service must be listed.
				requiresServices: ["cache"],
				run: ({ next }) => next(),
			});
			defineCacheMiddleware({
				// @ts-expect-error Only required services may be listed.
				requiresServices: ["cache", "clock", "db"],
				run: ({ next }) => next(),
			});
			defineCacheMiddleware({
				// @ts-expect-error Each required service is listed once.
				requiresServices: ["cache", "cache", "clock"],
				run: ({ next }) => next(),
			});
			// @ts-expect-error The helper form needs its requiresServices list.
			defineCacheMiddleware({ run: ({ next }) => next() });
			createMiddleware({
				// @ts-expect-error The direct form declares no service requirements.
				requiresServices: ["cache"],
				run: ({ next }) => next(),
			});
			createMiddleware({
				run: ({ ctx, next }) => {
					// @ts-expect-error The direct form has no typed ctx.services.
					void ctx.services.cache;
					return next();
				},
			});

			const widened: readonly ("cache" | "clock")[] = ["cache"];
			defineCacheMiddleware({
				// @ts-expect-error The list is a literal tuple, so every name is checked.
				requiresServices: widened,
				run: ({ next }) => next(),
			});
			// @ts-expect-error A requirement interface names at least one service.
			createMiddleware<{}>();
			// @ts-expect-error Required services have string names.
			createMiddleware<{ 1: Cache }>();
			// @ts-expect-error A requirement interface lists required services only.
			createMiddleware<{ cache?: Cache }>();
			// @ts-expect-error A requirement interface names each service.
			createMiddleware<Record<string, Cache>>();
		});
	});

	it("keeps reserved ctx.services checks on the helper form", () => {
		typesOnly(() => {
			const defineCacheMiddleware = createMiddleware<CacheRequirements>();

			defineCacheMiddleware({
				requiresServices: ["cache", "clock"],
				provides: {
					// @ts-expect-error ctx.services is reserved for injected services.
					services: z.object({ db: z.string() }),
				},
			});
			defineCacheMiddleware({
				requiresServices: ["cache", "clock"],
				run: ({ next }) =>
					// @ts-expect-error A next() payload cannot claim services.
					next({ services: { db: "fake" } }),
			});
		});
	});
});

describe("reserved ctx.services (runtime)", () => {
	const ok = (middleware: AnyMiddlewareContract[], run = () => "handled") =>
		createRoute({
			middleware,
			responses: { ok: { status: 200, schema: z.string() } },
			run: () => ({ type: "ok", data: run() }),
		});
	const withServices = { services: declaration(["db"], () => ({ db: {} })) };

	it("exposes services when createContext returns a frozen object", async () => {
		const app = await createApplication(
			[
				{
					method: "get",
					path: "/",
					contract: ok([]),
					createContext: () => Object.freeze({ tenant: "acme" }),
				},
			],
			withServices,
		);

		expect((await app.fetch(new Request("http://localhost/"))).status).toBe(200);
		await app.dispose();
	});

	it("rejects middleware that provides services through a compiler bypass", async () => {
		const bypass = createMiddleware({
			provides: { services: z.unknown() } as Record<string, z.ZodTypeAny>,
		});
		const route: HonoRoute = { method: "get", path: "/", contract: ok([bypass]) };

		expect(() => createHonoApp([route])).toThrow(
			"middleware[0] on GET / provides ctx.services, which Routa reserves for injected services.",
		);
		await expect(createApplication([route], withServices)).rejects.toThrow("provides ctx.services");
	});

	it("fails a request whose context claims services, with or without application services", async () => {
		const passesServices = createMiddleware({
			run: ({ next }) => next({ services: { db: "fake" } } as any),
		});
		const writesServices = createMiddleware({
			run: ({ ctx, next }) => {
				(ctx as Record<string, unknown>).services = { db: "fake" };
				return next();
			},
		});
		let handled = 0;
		const handler = () => {
			handled += 1;
			return "handled";
		};

		for (const options of [{}, withServices]) {
			const app = await createApplication(
				[
					{ method: "get", path: "/next", contract: ok([passesServices], handler) },
					{ method: "get", path: "/write", contract: ok([writesServices], handler) },
					{
						method: "get",
						path: "/context",
						contract: ok([], handler),
						createContext: () => ({ services: { db: "fake" } }),
					},
				],
				options,
			);

			for (const path of ["/next", "/write", "/context"]) {
				const response = await app.fetch(new Request(`http://localhost${path}`));
				expect({ path, status: response.status }).toEqual({ path, status: 500 });
			}
			await app.dispose();
		}

		expect(handled).toBe(0);
	});

	it("fails a request whose middleware writes ctx.services after next()", async () => {
		const writesLater = createMiddleware({
			run: async ({ ctx, next }) => {
				const result = await next();
				(ctx as Record<string, unknown>).services = { db: "fake" };
				return result;
			},
		});

		for (const options of [{}, withServices]) {
			const app = await createApplication(
				[{ method: "get", path: "/", contract: ok([writesLater], () => "handled") }],
				options,
			);

			expect((await app.fetch(new Request("http://localhost/"))).status).toBe(500);
			await app.dispose();
		}
	});

	it("fails a request whose middleware sets ctx.services to undefined without services", async () => {
		const clears = createMiddleware({
			run: ({ ctx, next }) => {
				(ctx as Record<string, unknown>).services = undefined;
				return next();
			},
		});
		const app = await createApplication([
			{ method: "get", path: "/", contract: ok([clears], () => "handled") },
		]);

		expect((await app.fetch(new Request("http://localhost/"))).status).toBe(500);
		await app.dispose();
	});

	it("fails a request whose createContext hides services in a non-enumerable key", async () => {
		for (const options of [{}, withServices]) {
			const app = await createApplication(
				[
					{
						method: "get",
						path: "/",
						contract: ok([]),
						createContext: () =>
							Object.defineProperty({}, "services", { value: { db: "fake" }, enumerable: false }),
					},
				],
				options,
			);

			expect((await app.fetch(new Request("http://localhost/"))).status).toBe(500);
			await app.dispose();
		}
	});

	it("keeps the handler's ctx.services fixed", async () => {
		const app = await createApplication(
			[
				servicesRoute((ctx) => {
					const original = ctx.services;
					return {
						reassigned: Reflect.set(ctx, "services", {}),
						deleted: Reflect.deleteProperty(ctx, "services"),
						kept: ctx.services === original,
					};
				}),
			],
			withServices,
		);

		expect(await (await get(app)).json()).toEqual({
			reassigned: false,
			deleted: false,
			kept: true,
		});
		await app.dispose();
	});
});

function expectType<T>(_value: T): void {}

describe("application environment", () => {
	it("reserves env even without a loader", async () => {
		const invalid = createMiddleware({
			provides: {
				// @ts-expect-error reserved even without a configured loader
				env: z.string(),
			},
		});
		const write = createMiddleware({
			run: ({ ctx, next }) => {
				(ctx as Record<string, unknown>).env = {};
				return next();
			},
		});
		const pass = createMiddleware({
			run: ({ next }) =>
				// @ts-expect-error middleware cannot supply env
				next({ env: {} }),
		});
		let observed = false;
		const observe = createMiddleware({
			run: ({ next }) => {
				observed = true;
				return next();
			},
		});
		const route = (item: AnyMiddlewareContract): HonoRoute => ({
			method: "get",
			path: "/services",
			contract: createRoute({
				middleware: [item, observe],
				responses: { ok: { status: 200, schema: z.string() } },
				run: () => ({ type: "ok", data: "unexpected" }),
			}),
		});
		await expect(createApplication([route(invalid)])).rejects.toThrow("provides ctx.env");
		for (const options of [{}, { env: () => ({}) }]) {
			for (const item of [write, pass]) {
				const app = await createApplication([route(item)], options);
				expect((await get(app)).status).toBe(500);
				expect(observed).toBe(false);
				await app.dispose();
			}
		}
	});
	it("keeps an absent environment out of downstream middleware during next()", async () => {
		for (const attack of ["late", "prototype"]) {
			const seen: unknown[] = [];
			const upstream = createMiddleware({
				run: async ({ ctx, next }) => {
					if (attack === "prototype") {
						Object.setPrototypeOf(ctx, { env: { fake: true } });
						return next();
					}
					const pending = next();
					try {
						(ctx as Record<string, unknown>).env = { fake: true };
					} finally {
						await pending;
					}
					return pending;
				},
			});
			const downstream = createMiddleware({
				run: ({ ctx, next }) => {
					seen.push("env" in ctx);
					return next();
				},
			});
			const app = await createApplication([
				{
					method: "get",
					path: "/services",
					contract: createRoute({
						middleware: [upstream, downstream],
						responses: { ok: { status: 204 } },
						run: () => ({ type: "ok" }),
					}),
				},
			]);
			try {
				const response = await get(app);
				expect(seen, attack).not.toContain(true);
				expect(response.status).toBe(500);
			} finally {
				await app.dispose();
			}
		}
	});
	it("awaits one environment per instance before services and concurrent requests", async () => {
		const gate = deferred();
		let calls = 0;
		let started = 0;
		const value = { nested: new Map(), token: 1n };
		const options = {
			env: async () => {
				calls++;
				await gate.promise;
				return value;
			},
			services: declaration(["db"], () => ({ db: ++started })),
		};
		const routes = [servicesRoute((ctx) => ctx.env === value && !Object.isFrozen(ctx.env))];
		const pending = createApplication(routes, options);
		expect(started).toBe(0);
		gate.resolve();
		const app = await pending;
		expect(await Promise.all([get(app), get(app)].map(async (r) => (await r).json()))).toEqual([
			true,
			true,
		]);
		expect(calls).toBe(1);
		await app.dispose();
		await (await createApplication(routes, options)).dispose();
		expect(calls).toBe(2);
	});
	it("discards arbitrary loader errors and invalid values before construction", async () => {
		let started = false;
		for (const [env, code] of [
			[
				() => {
					throw new Error("fake-secret");
				},
				"ROUTA_ENV_LOAD_FAILED",
			],
			[() => Promise.reject({ token: "fake-secret" }), "ROUTA_ENV_LOAD_FAILED"],
			[() => null, "ROUTA_ENV_INVALID_RESULT"],
			[() => ["fake-secret"], "ROUTA_ENV_INVALID_RESULT"],
			[() => "fake-secret", "ROUTA_ENV_INVALID_RESULT"],
		] as const) {
			const app = createApplication([], {
				env: env as () => object,
				services: declaration(["db"], () => ({ db: (started = true) })),
			});
			await expect(app).rejects.toMatchObject({
				code,
				message: "Routa environment initialization failed.",
			});
			await expect(app).rejects.not.toHaveProperty("cause");
		}
		expect(started).toBe(false);
	});
});
