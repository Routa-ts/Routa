import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import { project } from "../test/project.js";
import { run } from "./index.js";

type TestApp = {
	request: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
	dispose: () => Promise<void>;
};

type TestingModule = {
	createTestApp: (options?: unknown) => Promise<TestApp>;
};

/** Effects a fixture's factories record, shared with the test through `globalThis`. */
type Events = string[];

const clockServices = `import { defineServices } from "@routa-ts/core";

export interface Clock {
\tnow(): string;
}

export interface AppServices {
\tclock: Clock;
}

export const defineAppServices = defineServices<AppServices>();
`;

const productionConfig = `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({
\tlogger: false,
\tservices: defineAppServices(({ onCleanup }) => {
\t\tconst events = ((globalThis as { routaEvents?: string[] }).routaEvents ??= []);
\t\tevents.push("production clock built");
\t\tonCleanup(() => events.push("production clock released"));
\t\treturn { clock: { now: () => "production" } };
\t}),
});
`;

const timeRoute = `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/time")({
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ now: z.string() }) } },
\t\trun: ({ ctx }) => ({ type: "ok", data: { now: ctx.services.clock.now() } }),
\t}),
});
`;

/** A fake clock and its factory, written in an ordinary test file against the generated types. */
const fakeClock = `import type { Clock } from "../src/services.js";
import type { ServicesFactory } from "../.routa/testing.gen.js";

export class FakeClock implements Clock {
\tnow() {
\t\treturn "fake";
\t}
}

export const testAppServices: ServicesFactory<"application"> = ({ onCleanup }) => {
\tonCleanup(() => {});
\treturn { clock: new FakeClock() };
};
`;

const shorthandTypeChecks = `import { createTestApp, type ServicesFactory } from "../.routa/testing.gen.js";
import { testAppServices } from "./fakes.js";

// Type assertions only; never called.
export async function typeChecks() {
\tconst app = await createTestApp(testAppServices);
\tconst response: Response = await app.request("/time", { method: "GET" });
\tvoid response;
\tawait app.dispose();
\tawait createTestApp();
\tawait createTestApp({ services: testAppServices });
\t// @ts-expect-error A replacement returns its scope's complete contract.
\tawait createTestApp(() => ({}));
\t// @ts-expect-error A replacement returns services with the contract's types.
\tawait createTestApp(() => ({ clock: { now: () => 1 } }));
\t// @ts-expect-error The route file /time declares no services to replace.
\tawait createTestApp({ routes: { "/time": { services: testAppServices } } });
\t// @ts-expect-error Options hold services and routes only.
\tawait createTestApp({ service: testAppServices });
\t// @ts-expect-error ServicesFactory names only scopes that declare services.
\tconst missing: ServicesFactory<"/time"> = testAppServices;
\tvoid missing;
}
`;

const ordersServices = `import { defineServices } from "@routa-ts/core";

export interface Orders {
\topened(): string;
}

export interface OrdersServices {
\torders: Orders;
}

export interface CheckoutServices {
\tcheckout: { total(): string };
}

export const defineOrdersServices = defineServices<OrdersServices>();
export const defineCheckoutServices = defineServices<CheckoutServices>();
`;

const requestMiddleware = `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const withRequest = createMiddleware({
\tprovides: { tenant: z.string() },
\trun: ({ next }) => next({ tenant: "acme" }),
});
`;

/** Each production factory records when it builds and releases, so a test sees which ran. */
const ordersRoute = `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { defineCheckoutServices, defineOrdersServices } from "../../orders/services.js";

const events = () => ((globalThis as { routaEvents?: string[] }).routaEvents ??= []);

export default createRouteRoot("/orders")({
\tservices: defineOrdersServices(({ ctx, onCleanup }) => {
\t\tevents().push("production orders built");
\t\tonCleanup(() => events().push("production orders released"));
\t\tconst opened = \`\${ctx.tenant}@\${ctx.services.clock.now()}\`;
\t\treturn { orders: { opened: () => opened } };
\t}),
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ opened: z.string() }) } },
\t\trun: ({ ctx }) => ({ type: "ok", data: { opened: ctx.services.orders.opened() } }),
\t}),
\tpost: createRoute({
\t\tservices: defineCheckoutServices(({ ctx, onCleanup }) => {
\t\t\tevents().push("production checkout built");
\t\t\tonCleanup(() => events().push("production checkout released"));
\t\t\tconst total = \`total for \${ctx.services.orders.opened()}\`;
\t\t\treturn { checkout: { total: () => total } };
\t\t}),
\t\tresponses: { ok: { status: 200, schema: z.object({ total: z.string() }) } },
\t\trun: ({ ctx }) => ({ type: "ok", data: { total: ctx.services.checkout.total() } }),
\t}),
});
`;

/** Test doubles in an ordinary file: an object, a class, and factories typed by scope. */
const ordersFakes = `import type { Orders } from "../src/orders/services.js";
import type { ServicesFactory } from "../.routa/testing.gen.js";

const events = () => ((globalThis as { routaEvents?: string[] }).routaEvents ??= []);

export class FakeOrders implements Orders {
\tconstructor(private readonly by: string) {}

\topened() {
\t\treturn \`fake opened by \${this.by}\`;
\t}
}

export const testAppServices: ServicesFactory<"application"> = ({ onCleanup }) => {
\tevents().push("test clock built");
\tonCleanup(() => events().push("test clock released"));
\treturn { clock: { now: () => "test noon" } };
};

export const testOrdersServices: ServicesFactory<"/orders"> = ({ ctx, onCleanup }) => {
\tevents().push("test orders built");
\tonCleanup(() => events().push("test orders released"));
\treturn { orders: new FakeOrders(\`\${ctx.tenant}@\${ctx.services.clock.now()}\`) };
};

export const testCheckoutServices: ServicesFactory<"POST /orders"> = ({ ctx, onCleanup }) => {
\tevents().push("test checkout built");
\tonCleanup(() => events().push("test checkout released"));
\tconst checkout = { total: () => \`test total for \${ctx.services.orders.opened()}\` };
\treturn { checkout };
};
`;

const scopedTypeChecks = `import { createTestApp, type ServicesFactory } from "../.routa/testing.gen.js";
import { testAppServices, testCheckoutServices, testOrdersServices } from "./fakes.js";

// Type assertions only; never called.
export async function typeChecks() {
\tawait createTestApp({
\t\tservices: testAppServices,
\t\troutes: { "/orders": { services: testOrdersServices, methods: { post: { services: testCheckoutServices } } } },
\t});
\tawait createTestApp({ routes: { "/orders": { methods: { post: { services: testCheckoutServices } } } } });
\t// @ts-expect-error No route file declares /missing.
\tawait createTestApp({ routes: { "/missing": { services: testOrdersServices } } });
\t// @ts-expect-error GET /orders declares no services to replace.
\tawait createTestApp({ routes: { "/orders": { methods: { get: { services: testCheckoutServices } } } } });
\t// @ts-expect-error The route file /time declares no services to replace.
\tawait createTestApp({ routes: { "/time": { services: testOrdersServices } } });
\t// @ts-expect-error Each scope takes its own contract's factory.
\tawait createTestApp({ routes: { "/orders": { services: testCheckoutServices } } });
\t// @ts-expect-error A replacement returns its scope's complete contract.
\tawait createTestApp({ routes: { "/orders": { services: () => ({}) } } });
\tconst ordersFactory: ServicesFactory<"/orders"> = ({ ctx }) => {
\t\t// @ts-expect-error A route-file factory cannot read its own services.
\t\tvoid ctx.services.orders;
\t\treturn { orders: { opened: () => ctx.tenant } };
\t};
\tvoid ordersFactory;
\tconst checkoutFactory: ServicesFactory<"POST /orders"> = ({ ctx }) => ({
\t\tcheckout: { total: () => ctx.services.orders.opened() },
\t});
\tvoid checkoutFactory;
}
`;

/** A project with application services, filesystem middleware, and request-scoped services. */
function scopedProject(files: Record<string, string> = {}): string {
	return project({
		"src/services.ts": clockServices,
		"src/routa.ts": productionConfig,
		"src/routes/middleware.ts": requestMiddleware,
		"src/orders/services.ts": ordersServices,
		"src/routes/orders/route.ts": ordersRoute,
		"src/routes/time/route.ts": timeRoute,
		"test/fakes.ts": ordersFakes,
		"test/type-checks.ts": scopedTypeChecks,
		...files,
	});
}

describe("generated test applications", () => {
	it("replaces the application services factory with the shorthand form", async () => {
		const cwd = project({
			"src/services.ts": clockServices,
			"src/routa.ts": productionConfig,
			"src/routes/time/route.ts": timeRoute,
			"test/fakes.ts": fakeClock,
			"test/type-checks.ts": shorthandTypeChecks,
		});
		expectPassed(await run(["check"], { cwd }));
		const generated = readFileSync(join(cwd, ".routa/testing.gen.ts"), "utf8");
		expectPassed(await run(["generate"], { cwd }));
		expect(readFileSync(join(cwd, ".routa/testing.gen.ts"), "utf8")).toBe(generated);
		const events = resetEvents();
		const { createTestApp } = await importTesting(cwd);

		expect(events).toEqual([]);

		const app = await createTestApp(
			({ onCleanup }: { onCleanup: (callback: () => unknown) => void }) => {
				events.push("test clock built");
				onCleanup(() => events.push("test clock released"));
				return { clock: { now: () => "test" } };
			},
		);
		const response = await app.request("/time");

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ now: "test" });
		await app.dispose();
		expect(events).toEqual(["test clock built", "test clock released"]);
	}, 30_000);

	it("keeps the previous route table when writing the testing module fails", async () => {
		const cwd = project({
			"src/services.ts": clockServices,
			"src/routa.ts": productionConfig,
			"src/routes/time/route.ts": timeRoute,
		});
		expectPassed(await run(["generate"], { cwd }));
		const routes = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");

		mkdirSync(join(cwd, "src/routes/clock"), { recursive: true });
		writeFileSync(join(cwd, "src/routes/clock/route.ts"), timeRoute.replace('"/time"', '"/clock"'));
		rmSync(join(cwd, ".routa/testing.gen.ts"));
		mkdirSync(join(cwd, ".routa/testing.gen.ts"));

		await expect(async () => run(["generate"], { cwd })).rejects.toThrow("EISDIR");
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toBe(routes);
	});

	it("replaces route-file and method services while omitted scopes consume the replacements", async () => {
		const cwd = scopedProject();
		expectPassed(await run(["check"], { cwd }));
		const events = resetEvents();
		const { createTestApp } = await importTesting(cwd);
		const fakes = (await import(pathToFileURL(join(cwd, "test/fakes.ts")).href)) as Record<
			string,
			unknown
		>;

		// The method scope is replaced; the original route-file factory runs with the test clock.
		const methodOnly = await createTestApp({
			services: fakes.testAppServices,
			routes: { "/orders": { methods: { post: { services: fakes.testCheckoutServices } } } },
		});
		const methodOnlyResponse = await methodOnly.request("/orders", { method: "POST" });

		expect(await methodOnlyResponse.json()).toEqual({ total: "test total for acme@test noon" });
		await methodOnly.dispose();
		expect(events.splice(0)).toEqual([
			"test clock built",
			"production orders built",
			"test checkout built",
			"test checkout released",
			"production orders released",
			"test clock released",
		]);

		// The route-file scope is replaced; the original method factory consumes the fake orders.
		const routeFileOnly = await createTestApp({
			routes: { "/orders": { services: fakes.testOrdersServices } },
		});
		const routeFileResponse = await routeFileOnly.request("/orders", { method: "POST" });

		expect(await routeFileResponse.json()).toEqual({
			total: "total for fake opened by acme@production",
		});
		await routeFileOnly.dispose();
		expect(events.splice(0)).toEqual([
			"production clock built",
			"test orders built",
			"production checkout built",
			"production checkout released",
			"test orders released",
			"production clock released",
		]);
	}, 30_000);

	it("rejects replacements for scopes that declare no services before any factory runs", async () => {
		const cwd = scopedProject();
		expectPassed(await run(["generate"], { cwd }));
		const events = resetEvents();
		const { createTestApp } = await importTesting(cwd);
		const factory = () => ({});

		await expect(createTestApp({ routes: { "/missing": { services: factory } } })).rejects.toThrow(
			"Cannot replace services for /missing: no route file declares it.",
		);
		await expect(createTestApp({ routes: { "/time": { services: factory } } })).rejects.toThrow(
			"Cannot replace services for route file /time: it declares none.",
		);
		await expect(
			createTestApp({ routes: { "/orders": { methods: { get: { services: factory } } } } }),
		).rejects.toThrow("Cannot replace services for GET /orders: it declares none.");
		await expect(
			createTestApp({ routes: { "/orders": { methods: { put: { services: factory } } } } }),
		).rejects.toThrow(
			"Cannot replace services for PUT /orders: the route file declares no such method.",
		);
		await expect(createTestApp({ routes: { "/orders": { service: factory } } })).rejects.toThrow(
			'The replacement at routes["/orders"] accepts only services and methods, received "service".',
		);
		await expect(createTestApp({ services: { clock: {} } })).rejects.toThrow(
			"The replacement services for the application must be a factory.",
		);
		await expect(createTestApp({ env: {} })).rejects.toThrow(
			"Cannot replace env without a configured environment loader.",
		);
		await expect(createTestApp({ service: factory })).rejects.toThrow(
			'createTestApp() accepts only env, services and routes, received "service".',
		);
		expect(events).toEqual([]);
	}, 30_000);

	it("types a separately declared production factory with the generated contract type", async () => {
		const cwd = scopedProject({
			"src/reports/services.ts": `import { defineServices } from "@routa-ts/core";
import type { ServicesFactory } from "../../.routa/testing.gen.js";

export interface ReportsServices {
\treports: { title(): string };
}

export const defineReportsServices = defineServices<ReportsServices>();

// Declared apart from its route, so it names its scope's factory type.
export const reportsServices: ServicesFactory<"/reports"> = ({ ctx }) => ({
\treports: { title: () => \`weekly for \${ctx.tenant} at \${ctx.services.clock.now()}\` },
});
`,
			"src/routes/reports/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { defineReportsServices, reportsServices } from "../../reports/services.js";

export default createRouteRoot("/reports")({
\tservices: defineReportsServices(reportsServices),
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: ({ ctx }) => ({ type: "ok", data: ctx.services.reports.title() }),
\t}),
});
`,
		});
		expectPassed(await run(["check"], { cwd }));
		resetEvents();
		const { createTestApp } = await importTesting(cwd);
		const app = await createTestApp();

		expect(await (await app.request("/reports")).json()).toBe("weekly for acme at production");
		await app.dispose();
	}, 30_000);

	describe("lifecycle", () => {
		type OnCleanup = (callback: () => unknown) => void;
		type Factory = (context: { onCleanup: OnCleanup }) => unknown;
		let createTestApp: TestingModule["createTestApp"];
		let events: Events;

		beforeAll(async () => {
			const cwd = scopedProject();
			expectPassed(await run(["generate"], { cwd }));
			({ createTestApp } = await importTesting(cwd));
		}, 30_000);

		beforeEach(() => {
			events = resetEvents();
		});

		/** An application services factory that records under a label and owns one cleanup. */
		const clock =
			(label: string, release: () => unknown = () => events.push(`${label} released`)): Factory =>
			({ onCleanup }) => {
				events.push(`${label} built`);
				onCleanup(release);
				return { clock: { now: () => label } };
			};

		it("builds isolated instances without a listener", async () => {
			const listeners = () =>
				process.getActiveResourcesInfo().filter((resource) => resource === "TCPServerWrap").length;
			const before = listeners();
			const [first, second] = await Promise.all([
				createTestApp(clock("first")),
				createTestApp(clock("second")),
			]);

			expect(listeners()).toBe(before);
			expect(await (await first.request("/time")).json()).toEqual({ now: "first" });
			expect(await (await second.request("/time")).json()).toEqual({ now: "second" });
			await first.dispose();
			expect(await (await second.request("/time")).json()).toEqual({ now: "second" });
			await second.dispose();
			expect(events).toEqual(["first built", "second built", "first released", "second released"]);
		});

		it("rejects with the factory error after releasing the cleanup it registered", async () => {
			const failure = new Error("clock unavailable");

			await expect(
				createTestApp(({ onCleanup }: { onCleanup: OnCleanup }) => {
					events.push("test clock acquired");
					onCleanup(() => {
						events.push("test clock released");
						throw new Error("release failed too");
					});
					throw failure;
				}),
			).rejects.toBe(failure);
			expect(events).toEqual(["test clock acquired", "test clock released"]);
		});

		it("settles a request after its request cleanup", async () => {
			const app = await createTestApp({
				services: clock("test clock"),
				routes: {
					"/orders": {
						methods: {
							post: {
								services: ({ onCleanup }: { onCleanup: OnCleanup }) => {
									onCleanup(() => events.push("test checkout released"));
									return { checkout: { total: () => "1" } };
								},
							},
						},
					},
				},
			});
			const response = await app.request(
				new Request("http://example.test/orders", { method: "POST" }),
			);
			events.push(`response ${response.status}`);

			expect(await response.json()).toEqual({ total: "1" });
			await app.dispose();
			expect(events).toEqual([
				"test clock built",
				"production orders built",
				"test checkout released",
				"production orders released",
				"response 200",
				"test clock released",
			]);
		});

		it("drains accepted requests, rejects new ones, then releases application services", async () => {
			let finish = () => {};
			const gate = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const app = await createTestApp({
				services: clock("test clock"),
				routes: {
					"/orders": {
						services: async ({ onCleanup }: { onCleanup: OnCleanup }) => {
							events.push("request started");
							await gate;
							onCleanup(() => events.push("request released"));
							return { orders: { opened: () => "slow" } };
						},
					},
				},
			});
			const accepted = app.request("/orders");
			await Promise.resolve();
			const disposal = app.dispose();
			let disposed = false;
			void disposal.then(() => {
				disposed = true;
			});

			await expect(app.request("/time")).rejects.toThrow(
				"This Routa application is being disposed, so it accepts no new requests.",
			);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(disposed).toBe(false);
			expect(events).toEqual(["test clock built", "request started"]);

			finish();
			expect(await (await accepted).json()).toEqual({ opened: "slow" });
			await disposal;
			expect(events).toEqual([
				"test clock built",
				"request started",
				"request released",
				"test clock released",
			]);
		});

		it("shares one rejected outcome across repeated and concurrent disposal", async () => {
			const app = await createTestApp(({ onCleanup }: { onCleanup: OnCleanup }) => {
				onCleanup(() => events.push("first callback released"));
				onCleanup(() => {
					throw new Error("pool did not close");
				});
				onCleanup(() => events.push("last callback released"));
				return { clock: { now: () => "test" } };
			});
			const first = app.dispose();
			const concurrent = app.dispose();
			const firstError = await first.catch((error: unknown) => error);
			const repeatedError = await app.dispose().catch((error: unknown) => error);

			expect(concurrent).toBe(first);
			expect(repeatedError).toBe(firstError);
			expect(firstError).toBeInstanceOf(AggregateError);
			expect((firstError as AggregateError).errors.map((error: Error) => error.message)).toEqual([
				"pool did not close",
			]);
			expect(events).toEqual(["last callback released", "first callback released"]);
		});
	});
});

function resetEvents(): Events {
	const events: Events = [];
	(globalThis as { routaEvents?: Events }).routaEvents = events;
	return events;
}

async function importTesting(cwd: string): Promise<TestingModule> {
	return (await import(pathToFileURL(join(cwd, ".routa/testing.gen.ts")).href)) as TestingModule;
}

function expectPassed(result: {
	code: number;
	stdout?: string | undefined;
	stderr?: string | undefined;
}) {
	if (result.code !== 0 || result.stderr) {
		throw new Error(`routa failed:\n${result.stdout ?? ""}${result.stderr ?? ""}`);
	}

	expect(result.code).toBe(0);
}

it("shares the selected environment across factories, middleware and handlers", async () => {
	const cwd = project({
		"src/services.ts": clockServices,
		"src/env.ts": `let calls = 0;
 export async function loadEnv() {
 return { count: ++calls, ...({} as { label?: string }) };
 }`,
		"src/routa.ts": `import {createRouta} from "@routa-ts/core";
 import {defineAppServices} from "./services.js";
 import {loadEnv} from "./env.js";
 export default createRouta({logger:false, env: loadEnv, services: defineAppServices(({env}) => {
 const count: number = env.count;
 // @ts-expect-error no unknown keys
 void env.other;
 return {clock:{now:()=>String(count)}};
 })});`,
		"src/routes/time/route.ts": `import {createRouteRoot, createRoute, defineServices, createMiddleware} from "@routa-ts/core";
 import {z} from "zod";
 export interface Scoped { value: number; settings: object }
 export interface Method { same: boolean }
 const check = createMiddleware({run:({ctx,next})=> {
 if (typeof ctx.env.count !== "number") throw new Error("missing");
 return next();
 }});
 export default createRouteRoot("/time")({
 services: defineServices<Scoped>()(({ctx})=>({value:ctx.env.count,settings:ctx.env})),
 get:createRoute({services:defineServices<Method>()(({ctx})=>({same:ctx.env === ctx.services.settings})), middleware:[check],responses:{ok:{status:200,schema:z.string()}},
 run:({ctx})=>({type:"ok",data:[ctx.services.clock.now(),ctx.services.value,ctx.env.count,ctx.services.same && ctx.services.settings === ctx.env].join("/")})})
 });`,
		"test/types.ts": `import {createTestApp} from "../.routa/testing.gen.js";
 void createTestApp({env:{count:2},services:({env})=>({clock:{now:()=>String(env.count)}})});
 // @ts-expect-error missing count
 void createTestApp({env:{}});
 // @ts-expect-error wrong type
 void createTestApp({env:{count:"bad"}});`,
	});
	expectPassed(await run(["check"], { cwd }));
	const { createTestApp } = await importTesting(cwd);
	await expect(createTestApp({ env: null })).rejects.toThrow(
		"Routa environment initialization failed.",
	);
	for (const [options, expected] of [
		[{ env: { count: 9 } }, "9/9/9/true"],
		[undefined, "1/1/1/true"],
		[{ env: { count: 3 }, services: () => ({ clock: { now: () => "fake" } }) }, "fake/3/3/true"],
		[undefined, "2/2/2/true"],
	] as const) {
		const app = await createTestApp(options);
		try {
			expect(await (await app.request("/time")).json()).toBe(expected);
		} finally {
			await app.dispose();
		}
	}
});

it("explains how to break circular application service inference", async () => {
	const cwd = project({
		"src/services.ts": clockServices,
		"src/routa.ts": productionConfig.replace("logger: false", "env: () => ({}), logger: false"),
		"src/routes/time/route.ts": timeRoute,
	});
	const check = await run(["check"], { cwd });
	expect(check.stderr).toContain("ROUTA_ENV_LOADER_REQUIRED");
});

it.each([
	['import { load as loadEnv } from "envpkg";', 'typeof import("envpkg")["load"]'],
	[
		'import { "load-env" as loadEnv } from "./env.js";',
		'typeof import("../src/env.js")["load-env"]',
	],
	[
		'const loadEnv = () => ({count:1}); export { loadEnv as "load-env" };',
		'typeof import("../src/routa.js")["load-env"]',
	],
])("references the named loader independently of services for %s", async (loader, reference) => {
	const cwd = project({
		"src/services.ts": clockServices,
		"src/routa.ts":
			loader
			+ "\n"
			+ productionConfig
				.replace("logger: false", "env: loadEnv, logger: false")
				.replace("({ onCleanup }) => {", "({ onCleanup, env }) => { const n: number = env.count;"),
		"src/routes/time/route.ts": timeRoute,
		"src/provider.d.ts": 'declare module "envpkg" { export function load(): { count: number }; }',
		"src/env.ts": 'const load = () => ({count:1}); export {load as "load-env"};',
	});
	expectPassed(await run(["check"], { cwd }));
	expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(reference);
});

it("generates a reusable Node definition without initializing the project", async () => {
	const cwd = project({
		"src/services.ts": clockServices,
		"src/routa.ts": productionConfig.replace("logger: false", "port: 0, logger: false"),
		"src/routes/time/route.ts": timeRoute,
	});
	const events = resetEvents();
	expectPassed(await run(["generate"], { cwd }));
	const file = join(cwd, ".routa/app.gen.ts");
	const source = readFileSync(file, "utf8");
	rmSync(file);
	expectPassed(await run(["check"], { cwd }));
	expect(readFileSync(file, "utf8")).toBe(source);
	const { app } = await import(pathToFileURL(file).href);
	expect(events).toEqual([]);
	const { startServer } = await import("@routa-ts/core/node");
	const server = startServer(app);
	try {
		const { port } = await server.started;
		const response = await fetch("http://127.0.0.1:" + port + "/time");
		expect(await response.json()).toEqual({ now: "production" });
	} finally {
		await server.shutdown();
	}
	expect(events).toEqual(["production clock built", "production clock released"]);
}, 30000);
