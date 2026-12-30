import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { configValidator, project } from "../test/project.js";
import { run } from "./index.js";
import { generateOpenApi } from "./openapi.js";
import { validateProject } from "./project.js";
import { createProjectApplication, startRuntime } from "./runtime.js";

const clockContract = `import { defineServices } from "@routa-ts/core";

export interface Clock {
\tnow(): string;
}

export interface AppServices {
\tclock: Clock;
}

export const defineAppServices = defineServices<AppServices>();
`;

const timeRoute = `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/time")({
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ now: z.string() }) } },
\t\trun: ({ ctx }) => {
\t\t\t// Type assertions only; never called.
\t\t\tconst typeChecks = () => {
\t\t\t\t// @ts-expect-error Service references are readonly.
\t\t\t\tctx.services.clock = { now: () => "replaced" };
\t\t\t\t// @ts-expect-error Consumers see the declared interface, not the implementation.
\t\t\t\tctx.services.clock.tick();
\t\t\t\t// @ts-expect-error Only declared services exist.
\t\t\t\tvoid ctx.services.orders;
\t\t\t};
\t\t\tvoid typeChecks;
\t\t\treturn { type: "ok", data: { now: ctx.services.clock.now() } };
\t\t},
\t}),
});
`;

describe("application services", () => {
	it("types, generates, and serves services declared with a named helper", async () => {
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

class FixedClock {
\tnow() {
\t\treturn "2030-01-01T00:00:00.000Z";
\t}

\ttick() {}
}

export default createRouta({
\tservices: defineAppServices(() => ({ clock: new FixedClock() })),
});
`,
			"src/routes/time/route.ts": timeRoute,
		});

		const check = await run(["check"], { cwd });

		expectPassed(check);
		expect(check.code).toBe(0);
		const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(generated).toContain(
			'export const routaApplicationServices = [\n\t"clock"\n] as const;',
		);
		expect(generated).toContain(
			'export type RoutaApplicationServices = import("../src/services.js").AppServices;',
		);
		expect(generated).toContain("\t\tapplicationServices: RoutaApplicationServices;\n");

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const response = await application.fetch(new Request("http://localhost/time"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ now: "2030-01-01T00:00:00.000Z" });
		await application.dispose();
	}, 30_000);
});

const ordersContract = `import { defineServices } from "@routa-ts/core";

export interface Clock {
\tnow(): string;
}

export interface OrderStore {
\tcount(): number;
}

export interface AppServices {
\torders: OrderStore;
\tclock: Clock;
}

export const defineAppServices = defineServices<AppServices>();
`;

const ordersRoute = `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/orders")({
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ count: z.number(), at: z.string() }) } },
\t\trun: ({ ctx }) => ({
\t\t\ttype: "ok",
\t\t\tdata: { count: ctx.services.orders.count(), at: ctx.services.clock.now() },
\t\t}),
\t}),
});
`;

describe("application service declarations", () => {
	it("follows imported factories, helpers, and re-exported contracts", async () => {
		const cwd = servicesProject({
			"src/contracts/index.ts": 'export * from "./app.js";\n',
			"src/contracts/app.ts": ordersContract,
			"src/services.ts": `import { defineAppServices } from "./contracts/index.js";

class MemoryOrders {
\tconstructor(private readonly clock: { now(): string }) {}

\tcount() {
\t\treturn this.clock.now().length;
\t}
}

export const appServices = defineAppServices(async () => {
\tconst clock = { now: () => "2030-01-01" };
\treturn { clock, orders: new MemoryOrders(clock) };
});
`,
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { appServices as services } from "./services.js";

export default createRouta({ services });
`,
			"src/routes/orders/route.ts": ordersRoute,
		});

		const check = await run(["check"], { cwd });

		expectPassed(check);
		const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(generated).toContain(
			'export const routaApplicationServices = [\n\t"clock",\n\t"orders"\n] as const;',
		);
		expect(generated).toContain(
			'export type RoutaApplicationServices = import("../src/contracts/app.js").AppServices;',
		);

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const response = await application.fetch(new Request("http://localhost/orders"));

		expect(await response.json()).toEqual({ count: 10, at: "2030-01-01" });
		await application.dispose();
	}, 30_000);

	it("reads the inline helper form with a contract declared in src/routa.ts", async () => {
		const cwd = servicesProject({
			"src/routa.ts": `import { createRouta, defineServices } from "@routa-ts/core";

export interface AppServices {
\tclock: { now(): string };
}

export default createRouta({
\tservices: defineServices<AppServices>()(() => ({ clock: { now: () => "2030-01-01T00:00:00.000Z" } })),
});
`,
			"src/routes/time/route.ts": timeRoute.replace(
				/\t\t\t\t\/\/ @ts-expect-error Consumers[^\n]*\n[^\n]*\n/,
				"",
			),
		});

		const check = await run(["check"], { cwd });

		expectPassed(check);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'export type RoutaApplicationServices = import("../src/routa.js").AppServices;',
		);
	}, 30_000);

	it("reads every service of a contract merged across interface declarations", async () => {
		const cwd = servicesProject({
			"src/services.ts": `import { defineServices } from "@routa-ts/core";

export interface AppServices {
\tclock: { now(): string };
}

export interface AppServices {
\tdb: { name: string };
}

export const defineAppServices = defineServices<AppServices>();
`,
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({
\tservices: defineAppServices(() => ({ clock: { now: () => "" }, db: { name: "orders" } })),
});
`,
			"src/routes/status/route.ts": statusRoute,
		});

		expect((await run(["generate"], { cwd })).code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'export const routaApplicationServices = [\n\t"clock",\n\t"db"\n] as const;',
		);

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		await application.dispose();
	});

	it("reads a contract declared as an object type alias", async () => {
		const cwd = servicesProject({
			"src/routa.ts": `import { createRouta, defineServices } from "@routa-ts/core";

export type AppServices = {
\tclock: { now(): string };
\tdb: { name: string };
};

export default createRouta({
\tservices: defineServices<AppServices>()(() => ({ clock: { now: () => "" }, db: { name: "orders" } })),
});
`,
			"src/routes/status/route.ts": statusRoute,
		});

		expect((await run(["generate"], { cwd })).code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'export const routaApplicationServices = [\n\t"clock",\n\t"db"\n] as const;',
		);
	});

	it("reads services from a spread of a const object literal, local or imported", async () => {
		const factory = 'defineAppServices(() => ({ clock: { now: () => "" } }))';

		for (const files of <Record<string, string>[]>[
			{
				"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const extra = { services: ${factory} };

export default createRouta({ ...extra });
`,
			},
			{
				"src/config.ts": `import { defineAppServices } from "./services.js";

export const serviceConfig = { services: ${factory} };
`,
				"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { serviceConfig } from "./config.js";

export default createRouta({ port: 3000, ...serviceConfig });
`,
			},
			{
				"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const config = { port: 3000, services: ${factory} };

export default createRouta(config);
`,
			},
		]) {
			const cwd = servicesProject({
				"src/services.ts": clockContract,
				"src/routes/status/route.ts": statusRoute,
				...files,
			});

			expect(validateProject(cwd)).toMatchObject({
				diagnostics: [],
				warnings: [],
			});
			expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
				'export const routaApplicationServices = [\n\t"clock"\n] as const;',
			);

			const { application } = await createProjectApplication(cwd, cwd, "dev");
			await application.dispose();
		}
	});

	it("reads services from a default re-exported or imported from another module", async () => {
		for (const routa of [
			'export { default } from "./config.js";\n',
			'import config from "./config.js";\n\nexport default config;\n',
		]) {
			const cwd = servicesProject({
				"src/services.ts": clockContract,
				"src/routes/status/route.ts": statusRoute,
				"src/config.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({ services: defineAppServices(() => ({ clock: { now: () => "" } })) });
`,
				"src/routa.ts": routa,
			});

			expect(validateProject(cwd), routa).toMatchObject({
				diagnostics: [],
				warnings: [],
			});
			expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
				'export const routaApplicationServices = [\n\t"clock"\n] as const;',
			);

			const { application } = await createProjectApplication(cwd, cwd, "dev");
			await application.dispose();
		}
	});

	it("reads services from createRouta imported under another name or as a namespace", () => {
		const factory = 'defineAppServices(() => ({ clock: { now: () => "" } }))';

		for (const routa of [
			`import { createRouta as defineApi } from "@routa-ts/core";\nimport { defineAppServices } from "./services.js";\n\nexport default defineApi({ services: ${factory} });\n`,
			`import * as core from "@routa-ts/core";\nimport { defineAppServices } from "./services.js";\n\nexport default core.createRouta({ services: ${factory} });\n`,
		]) {
			const cwd = servicesProject({
				"src/services.ts": clockContract,
				"src/routes/status/route.ts": statusRoute,
				"src/routa.ts": routa,
			});

			expect(validateProject(cwd), routa).toMatchObject({
				diagnostics: [],
				warnings: [],
			});
			expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8"), routa).toContain(
				'export const routaApplicationServices = [\n\t"clock"\n] as const;',
			);
		}
	});

	it("reads services from createRouta that a local module re-exports from @routa-ts/core", () => {
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routes/status/route.ts": statusRoute,
			"src/config-helpers.ts": 'export { createRouta } from "@routa-ts/core";\n',
			"src/routa.ts": `import { createRouta } from "./config-helpers.js";
import { defineAppServices } from "./services.js";

export default createRouta({ services: defineAppServices(() => ({ clock: { now: () => "" } })) });
`,
		});

		expect(validateProject(cwd)).toMatchObject({
			diagnostics: [],
			warnings: [],
		});
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'export const routaApplicationServices = [\n\t"clock"\n] as const;',
		);
	});

	it("reads services only from the default-exported createRouta config", () => {
		const factory = 'defineAppServices(() => ({ clock: { now: () => "" } }))';

		for (const [routa, names] of [
			[
				`const preview = createRouta({ services: ${factory} });\n\nexport default createRouta({ port: 3000 });\n`,
				undefined,
			],
			[`const app = createRouta({ services: ${factory} });\n\nexport default app;\n`, ["clock"]],
		] as const) {
			const cwd = servicesProject({
				"src/services.ts": clockContract,
				"src/routes/status/route.ts": statusRoute,
				"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

${routa}`,
			});

			expect(validateProject(cwd).diagnostics, routa).toEqual([]);
			expect(
				readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8").includes(
					"routaApplicationServices",
				),
				routa,
			).toBe(names !== undefined);
		}
	});

	it("warns when a spread or computed key it cannot read may hide services", () => {
		const warning = {
			code: "ROUTA_SERVICES_SPREAD_UNRESOLVED",
			severity: "warning",
			message:
				"The createRouta config in src/routa.ts has a spread, computed key, or config argument that cannot be statically read, so application services inside it cannot be read.",
			file: "src/routa.ts",
			suggestion:
				"Declare application services as a visible services member of the createRouta object, after any spread, or spread a const object literal. Startup rejects services that routa generate could not read.",
		};

		const validate = configValidator({ "src/services.ts": clockContract });
		for (const [config, warnings] of [
			["{ ...makeConfig() }", [warning]],
			['{ [key]: "127.0.0.1" }', [warning]],
			["{ ...tuning }", []],
			["makeConfig()", [warning]],
			["tuning", []],
			[
				"{ ...makeConfig(), services: defineAppServices(() => ({ clock: { now: () => '' } })) }",
				[],
			],
			[
				"{ services: defineAppServices(() => ({ clock: { now: () => '' } })), ...makeConfig() }",
				[warning],
			],
		] as const) {
			const validation = validate(`import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const key = "host";
const tuning = { port: 3000 };
const makeConfig = () => ({ port: 3000 });

export default createRouta(${config});
`);

			expect({
				config,
				diagnostics: validation.diagnostics,
				warnings: validation.warnings.filter((item) => item.code.startsWith("ROUTA_SERVICES_")),
			}).toEqual({
				config,
				diagnostics: [],
				warnings,
			});
		}
	});

	it("reports services declarations it cannot follow", () => {
		const validate = configValidator();
		for (const services of [
			"async () => ({ clock: {} })",
			"makeServices()",
			"defineServices()(() => ({}))",
			"helpers.defineAppServices(() => ({}))",
			"first",
		]) {
			const validation = validate(`import { createRouta, defineServices } from "@routa-ts/core";

const makeServices = () => async () => ({});
const helpers = { defineAppServices: defineServices<{ clock: string }>() };
const first: unknown = second;
const second: unknown = first;

export default createRouta({ services: ${services} });
`);

			expect({ services, diagnostics: validation.diagnostics }).toEqual({
				services,
				diagnostics: [
					{
						code: "ROUTA_SERVICES_UNRESOLVED",
						severity: "error",
						message:
							"Application services in src/routa.ts cannot be statically resolved to a service contract.",
						file: "src/routa.ts",
						suggestion:
							"Declare `const defineAppServices = defineServices<AppServices>();` and set `services: defineAppServices(factory)`, or write `services: defineServices<AppServices>()(factory)`. Each binding must be a const declaration or a relative import.",
					},
				],
			});
		}
	});

	it("reports contracts it cannot resolve or reference", () => {
		const cases = [
			[
				"defineServices<{ clock: string }>()",
				"",
				"Service contract { clock: string } is not a named interface or type.",
			],
			["defineServices<Missing>()", "", "Service contract Missing cannot be resolved"],
			[
				"defineServices<AppServices>()",
				"interface AppServices { clock: string }\n",
				"Service contract AppServices in src/routa.ts is not exported, so generated types cannot reference it.",
			],
		] as const;

		for (const [helper, declaration, message] of cases) {
			const cwd = servicesProject({
				"src/routa.ts": `import { createRouta, defineServices } from "@routa-ts/core";

${declaration}export default createRouta({ services: ${helper}(() => ({ clock: "" })) });
`,
			});
			const diagnostics = validateProject(cwd, { write: false }).diagnostics;

			expect(
				diagnostics.map((item) => item.code),
				helper,
			).toEqual(["ROUTA_SERVICES_CONTRACT_UNRESOLVED"]);
			expect(diagnostics[0]?.message).toContain(message);
		}
	});

	it("reports a contract re-exported in a cycle instead of following it forever", () => {
		const cwd = servicesProject({
			"src/contracts/a.ts": `export type { AppServices } from "./b.js";\n`,
			"src/contracts/b.ts": `export type { AppServices } from "./a.js";\n`,
			"src/routa.ts": `import { createRouta, defineServices } from "@routa-ts/core";
import type { AppServices } from "./contracts/a.js";

export default createRouta({ services: defineServices<AppServices>()(() => ({}) as never) });
`,
		});
		const diagnostics = validateProject(cwd, { write: false }).diagnostics;

		expect(diagnostics.map((item) => item.code)).toEqual(["ROUTA_SERVICES_CONTRACT_UNRESOLVED"]);
		expect(diagnostics[0]?.message).toContain("Service contract AppServices cannot be resolved");
	});

	it("reports contracts that are not a fixed set of required services", () => {
		const cases = [
			["export interface AppServices { clock?: string }", 'declares service "clock" optional'],
			["export interface AppServices { [name: string]: unknown }", "has an index signature"],
			[
				"interface Base { clock: string }\nexport interface AppServices extends Base { db: string }",
				"extends another type",
			],
			["export type AppServices = Record<string, unknown>;", "is not an object type"],
			["export interface AppServices<T> { clock: T }", "declares type parameters"],
			["export type AppServices = { [name: string]: unknown };", "has an index signature"],
			[
				'export interface AppServices { ["cl" + "ock"]: string }',
				'has a computed service name `["cl" + "ock"]`',
			],
		] as const;

		const validate = configValidator();
		for (const [contract, problem] of cases) {
			const validation = validate(`import { createRouta, defineServices } from "@routa-ts/core";

${contract}

export default createRouta({ services: defineServices<AppServices>()(() => ({}) as never) });
`);

			expect({ contract, diagnostics: validation.diagnostics }).toEqual({
				contract,
				diagnostics: [
					{
						code: "ROUTA_SERVICES_CONTRACT_UNSUPPORTED",
						severity: "error",
						message: `Service contract AppServices ${problem}.`,
						file: "src/routa.ts",
						suggestion:
							"Declare each service as a required property with a plain name, directly in an interface or object type, without index signatures or extends.",
					},
				],
			});
		}
	});

	it("keeps plain-import projects free of ctx.services and generated service state", async () => {
		const cwd = servicesProject({
			"src/clock.ts": "export const clock = { now: () => 'plain' };\n",
			"src/routes/time/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { clock } from "../../clock.js";

export default createRouteRoot("/time")({
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ now: z.string() }) } },
\t\trun: ({ ctx }) => {
\t\t\t// Type assertions only; never called.
\t\t\tconst typeChecks = () => {
\t\t\t\t// @ts-expect-error No loader configured.
\t\t\t\tvoid ctx.env;
\t\t\t\t// @ts-expect-error No services are configured.
\t\t\t\tvoid ctx.services;
\t\t\t};
\t\t\tvoid typeChecks;
\t\t\treturn { type: "ok", data: { now: clock.now() } };
\t\t},
\t}),
});
`,
		});

		const check = await run(["check"], { cwd });

		expectPassed(check);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).not.toMatch(/services/i);

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		expect(await (await application.fetch(new Request("http://localhost/time"))).json()).toEqual({
			now: "plain",
		});
		await application.dispose();
	}, 30_000);

	it("generates without executing application modules or factories", async () => {
		const sentinel = join(mkdtempSync(join(tmpdir(), "routa-services-sentinel-")), "executed");
		const sideEffect = `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "module");\n`;
		const cwd = servicesProject({
			"src/services.ts": `${sideEffect}${clockContract}`,
			"src/routa.ts": `${sideEffect}import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({
\tservices: defineAppServices(() => {
\t\twriteFileSync(${JSON.stringify(sentinel)}, "factory");
\t\treturn { clock: { now: () => "" } };
\t}),
});
`,
			"src/routes/status/route.ts": statusRoute,
		});

		const generate = await run(["generate"], { cwd });

		expect(generate.stderr ?? "").toBe("");
		expect(generate.code).toBe(0);
		expect(existsSync(sentinel)).toBe(false);
	});

	it("generates the same metadata however the contract orders its services", async () => {
		const generated = [];

		for (const contract of [
			ordersContract,
			ordersContract.replace(
				"\torders: OrderStore;\n\tclock: Clock;",
				"\tclock: Clock;\n\torders: OrderStore;",
			),
		]) {
			const cwd = servicesProject({
				"src/services.ts": contract,
				"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({ services: defineAppServices(() => ({}) as never) });
`,
				"src/routes/orders/route.ts": ordersRoute,
			});

			expect((await run(["generate"], { cwd })).code).toBe(0);
			const first = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
			expect((await run(["generate"], { cwd })).code).toBe(0);
			expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toBe(first);
			generated.push(first);
		}

		expect(generated[1]).toBe(generated[0]);
	});

	it("leaves OpenAPI unchanged when a project adopts application services", () => {
		const plain = servicesProject({ "src/routes/orders/route.ts": ordersRoute });
		const withServices = servicesProject({
			"src/services.ts": ordersContract,
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({ services: defineAppServices(() => ({}) as never) });
`,
			"src/routes/orders/route.ts": ordersRoute,
		});

		const document = generateOpenApi(withServices);

		expect(document).toEqual(generateOpenApi(plain));
		expect(JSON.stringify(document)).not.toMatch(/services|clock|OrderStore/);
	});
});

type Observed = { events: string[] };

/** What fixture modules record; they run in this process, so `globalThis` is shared. */
function observed(key: string): Observed {
	const store = globalThis as unknown as Record<string, Observed>;
	store[key] ??= { events: [] };
	return store[key];
}

describe("application services at startup", () => {
	afterEach(() => {
		process.exitCode = undefined;
	});

	it("refuses services that routa generate could not read", async () => {
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const config = () => ({ services: defineAppServices(() => ({ clock: { now: () => "" } })) });

export default createRouta({ ...config() });
`,
			"src/routes/status/route.ts": statusRoute,
		});

		expect((await run(["generate"], { cwd })).code).toBe(0);
		await expect(createProjectApplication(cwd, cwd, "dev")).rejects.toThrow(
			"src/routa.ts configures services that routa generate could not read from source",
		);
	});

	it("refuses generated services that src/routa.ts no longer configures", async () => {
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({ services: defineAppServices(() => ({ clock: { now: () => "" } })) });
`,
			"src/routes/status/route.ts": statusRoute,
		});

		expect((await run(["generate"], { cwd })).code).toBe(0);
		writeFileSync(
			join(cwd, "src/routa.ts"),
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
		);

		await expect(createProjectApplication(cwd, cwd, "dev")).rejects.toThrow(
			".routa/routes.gen.ts declares application services, but src/routa.ts configures none. Run routa generate.",
		);
	});

	it("fails startup with the factory error after releasing what it acquired", async () => {
		const key = `routa-startup-${Math.random()}`;
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const observed = (globalThis as any)[${JSON.stringify(key)}];

export default createRouta({
\tlogger: false,
\tservices: defineAppServices(({ onCleanup }) => {
\t\tobserved.events.push("pool acquired");
\t\tonCleanup(() => observed.events.push("pool released"));
\t\tthrow new Error("clock unavailable");
\t}),
});
`,
			"src/routes/status/route.ts": statusRoute,
		});
		const record = observed(key);

		expect((await run(["generate"], { cwd })).code).toBe(0);
		await expect(startRuntime(cwd, cwd)).rejects.toThrow("clock unavailable");
		expect(record.events).toEqual(["pool acquired", "pool released"]);
	});

	it("tells the developer which port is taken and how to choose another", async () => {
		const blocker = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
		const address = blocker.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const cwd = servicesProject({
			"src/routa.ts": `import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({ port: ${port}, logger: false });\n`,
			"src/routes/status/route.ts": statusRoute,
		});
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

		try {
			expect((await run(["generate"], { cwd })).code).toBe(0);
			await startRuntime(cwd, cwd);
			await expect
				.poll(() => consoleError.mock.calls.flat(), { timeout: 5_000 })
				.toContain(
					`Port ${port} on 127.0.0.1 is already in use. Stop the process using it, or set PORT to another port.`,
				);
			expect(process.exitCode).toBe(1);
		} finally {
			consoleError.mockRestore();
			blocker.close();
		}
	});

	it("releases services and keeps the listener failure primary when the port is taken", async () => {
		const key = `routa-listen-${Math.random()}`;
		const blocker = createServer();
		await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
		const address = blocker.address();
		const port = typeof address === "object" && address ? address.port : 0;
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routa.ts": `import { createLogger, createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const observed = (globalThis as any)[${JSON.stringify(key)}];

export default createRouta({
\tport: ${port},
\tlogger: createLogger({
\t\tsink: (event) => {
\t\t\tobserved.events.push(event.event);
\t\t\tif (event.event === "api.start_failed") throw new Error("log sink down");
\t\t},
\t}),
\tservices: defineAppServices(({ onCleanup }) => {
\t\tonCleanup(() => {
\t\t\tobserved.events.push("clock released");
\t\t\tthrow new Error("release failed");
\t\t});
\t\treturn { clock: { now: () => "" } };
\t}),
});
`,
			"src/routes/status/route.ts": statusRoute,
		});
		const record = observed(key);

		try {
			expect((await run(["generate"], { cwd })).code).toBe(0);
			await startRuntime(cwd, cwd);
			await expect
				.poll(() => record.events, { timeout: 5_000 })
				.toEqual(["api.start_failed", "clock released", "services.cleanup_failed"]);
			expect(process.exitCode).toBe(1);
		} finally {
			blocker.close();
		}
	});

	it("releases services and keeps the listener failure primary when the port is invalid", async () => {
		const key = `routa-listen-invalid-${Math.random()}`;
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routa.ts": `import { createLogger, createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const observed = (globalThis as any)[${JSON.stringify(key)}];

export default createRouta({
\tport: -1,
\tlogger: createLogger({
\t\tsink: (event) => {
\t\t\tobserved.events.push(event.event);
\t\t\tif (event.event === "services.cleanup_failed") throw new Error("log sink down");
\t\t},
\t}),
\tservices: defineAppServices(({ onCleanup }) => {
\t\tonCleanup(() => {
\t\t\tobserved.events.push("clock released");
\t\t\tthrow new Error("release failed");
\t\t});
\t\treturn { clock: { now: () => "" } };
\t}),
});
`,
			"src/routes/status/route.ts": statusRoute,
		});
		const record = observed(key);

		expect((await run(["generate"], { cwd })).code).toBe(0);
		await expect(startRuntime(cwd, cwd)).rejects.toMatchObject({
			code: "ERR_SOCKET_BAD_PORT",
		});
		expect(record.events).toEqual(["clock released", "services.cleanup_failed"]);
	});

	it("logs how many cleanup callbacks failed at startup, without their errors", async () => {
		const key = `routa-cleanup-data-${Math.random()}`;
		const cwd = servicesProject({
			"src/services.ts": clockContract,
			"src/routa.ts": `import { createLogger, createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

const observed = (globalThis as any)[${JSON.stringify(key)}];

export default createRouta({
\tport: -1,
\tlogger: createLogger({
\t\tsink: (event) => {
\t\t\tif (event.event === "services.cleanup_failed") observed.events.push(JSON.stringify(event));
\t\t},
\t}),
\tservices: defineAppServices(({ onCleanup }) => {
\t\tonCleanup(() => {
\t\t\tthrow new Error("release failed with secret detail");
\t\t});
\t\treturn { clock: { now: () => "" } };
\t}),
});
`,
			"src/routes/status/route.ts": statusRoute,
		});
		const record = observed(key);

		expect((await run(["generate"], { cwd })).code).toBe(0);
		await expect(startRuntime(cwd, cwd)).rejects.toMatchObject({
			code: "ERR_SOCKET_BAD_PORT",
		});
		expect(record.events.map((line) => JSON.parse(line).data)).toEqual([{ failureCount: 1 }]);
		expect(record.events.join("\n")).not.toMatch(/secret detail|Error|at /);
	});
});

const statusRoute = `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => ({ type: "ok", data: { ok: true } }),
\t}),
});
`;

const middlewareFile = (body: string) => `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

${body}`;

it("reserves ctx.env without a configured loader", () => {
	const cwd = servicesProject({
		"src/routes/middleware.ts": middlewareFile(
			"export const withDb = createMiddleware({ provides: { env: z.string() }, run: ({next}) => next({env:'fake'}) });",
		),
		"src/routes/status/route.ts": statusRoute,
	});
	expect(
		validateProject(cwd, { write: false }).diagnostics.filter(
			(d) => d.code === "ROUTA_CONTEXT_RESERVED" && d.message.includes("ctx.env"),
		),
	).toHaveLength(2);
});

describe("reserved ctx.services (routa check)", () => {
	it("reports middleware that provides services, literally or through a named binding", () => {
		for (const body of [
			"export const withDb = createMiddleware({ provides: { services: z.object({ db: z.string() }) } });\n",
			"const provides = { services: z.object({ db: z.string() }) };\n\nexport const withDb = createMiddleware({ provides });\n",
			'import { dbProvides } from "../provides.js";\n\nexport const withDb = createMiddleware({ provides: dbProvides });\n',
		]) {
			const cwd = servicesProject({
				"src/provides.ts":
					'import { z } from "zod";\n\nexport const dbProvides = { services: z.object({ db: z.string() }) };\n',
				"src/routes/middleware.ts": middlewareFile(body),
				"src/routes/status/route.ts": statusRoute,
			});
			const diagnostics = validateProject(cwd, { write: false }).diagnostics;

			expect(diagnostics).toEqual([
				{
					code: "ROUTA_CONTEXT_RESERVED",
					severity: "error",
					message:
						"Middleware withDb provides ctx.services, which Routa reserves for injected services.",
					file: "src/routes/middleware.ts",
					suggestion:
						"Rename the context key. To share an application dependency, declare it as an application service.",
				},
			]);
		}
	});

	it("reports middleware that passes services to next()", () => {
		for (const body of [
			"export const withDb = createMiddleware({ run: ({ next }) => next({ services: { db: 'fake' } }) });\n",
			"export const withDb = createMiddleware({ run: ({ next: proceed }) => proceed({ services: {} }) });\n",
			"export const withDb = createMiddleware({ run: (args) => args.next({ services: {} } as never) });\n",
			"export const withDb = createMiddleware({\n\trun({ next }) {\n\t\tconst payload = { services: {} };\n\t\treturn next(payload as never);\n\t},\n});\n",
			"export const withDb = createMiddleware({\n\trun: ({ next }) => {\n\t\tconst extra = { services: {} };\n\t\treturn next({ ...extra } as never);\n\t},\n});\n",
		]) {
			const cwd = servicesProject({
				"src/routes/middleware.ts": middlewareFile(body),
				"src/routes/status/route.ts": statusRoute,
			});

			expect(validateProject(cwd, { write: false }).diagnostics, body).toMatchObject([
				{
					code: "ROUTA_CONTEXT_RESERVED",
					message:
						"Middleware withDb passes ctx.services to next(), which Routa reserves for injected services.",
				},
			]);
		}
	});

	it("checks only the payload and next bindings visible at each continuation call", () => {
		const cwd = servicesProject({
			"src/routes/middleware.ts": middlewareFile(`
export const withAudit = createMiddleware({
	run: ({ next }) => {
		if (Math.random() > 2) {
			const payload = { services: 'logged' };
			void payload;
		}
		const payload = { audited: true };
		return next(payload as never);
	},
});

export const withCallback = createMiddleware({
	run: ({ next }) => {
		const payload = { services: 'logged', tenant: 'acme' };
		const forward = (payload: { tenant: string }) => next(payload as never);
		return forward({ tenant: payload.tenant });
	},
});

export const withLabel = createMiddleware({
	run: ({ next }) => {
		if (Math.random() < 2) {
			const next = (value: object) => value;
			next({ services: 'label' });
		}
		return next();
	},
});

export const withLoop = createMiddleware({
	run: ({ next }) => {
		const payload = { services: 'logged' };
		void payload;
		for (const payload of [{ tenant: 'acme' }]) {
			return next(payload as never);
		}
		return next();
	},
});

export const withLet = createMiddleware({
	run: ({ next }) => {
		const payload = { services: 'logged' };
		void payload;
		if (Math.random() < 2) {
			let payload = { tenant: 'acme' };
			return next(payload as never);
		}
		return next();
	},
});

const subscribe = (next: (value: { services: string }) => void) => next({ services: 'feed' });

export const withFeed = createMiddleware({
	run: ({ next }) => {
		[1].forEach((next) => next);
		subscribe((value) => value);
		const notify = (next: (value: object) => void) => next({ services: 'queued' });
		notify(() => undefined);
		return next();
	},
});
`),
			"src/routes/status/route.ts": statusRoute,
		});

		const { routes, diagnostics } = validateProject(cwd, { write: false });
		expect(diagnostics).toEqual([]);
		expect(routes[0].middleware.map(({ name }) => name)).toEqual([
			"withAudit",
			"withCallback",
			"withLabel",
			"withLoop",
			"withLet",
			"withFeed",
		]);
	});

	it("reads named provides bindings into generated context", () => {
		const cwd = servicesProject({
			"src/provides.ts":
				'import { z } from "zod";\n\nexport const userProvides = { user: z.object({ id: z.string() }) };\n',
			"src/routes/middleware.ts": middlewareFile(
				'import { userProvides } from "../provides.js";\n\nexport const withUser = createMiddleware({ provides: userProvides });\n',
			),
			"src/routes/status/route.ts": statusRoute,
		});
		const inline = servicesProject({
			"src/routes/middleware.ts": middlewareFile(
				"export const withUser = createMiddleware({ provides: { user: z.object({ id: z.string() }) } });\n",
			),
			"src/routes/status/route.ts": statusRoute,
		});
		const { routes, diagnostics } = validateProject(cwd, { write: false });

		expect(diagnostics).toEqual([]);
		expect(routes[0]?.ctx).toEqual(["user"]);
		expect(routes).toEqual(validateProject(inline, { write: false }).routes);
	});

	it("reports provides declarations it cannot read instead of treating them as empty", () => {
		for (const provides of [
			"makeProvides()",
			"{ ...base, user: z.string() }",
			"{ [key]: z.string() }",
		]) {
			const cwd = servicesProject({
				"src/routes/middleware.ts": middlewareFile(
					`const key = "user";\nconst base = {};\nconst makeProvides = () => ({ user: z.string() });\n\nexport const withUser = createMiddleware({ provides: ${provides} });\n`,
				),
				"src/routes/status/route.ts": statusRoute,
			});

			expect({ provides, diagnostics: validateProject(cwd, { write: false }).diagnostics }).toEqual(
				{
					provides,
					diagnostics: [
						{
							code: "ROUTA_MIDDLEWARE_PROVIDES_UNRESOLVED",
							severity: "error",
							message: "Middleware withUser declares provides that cannot be statically read.",
							file: "src/routes/middleware.ts",
							suggestion:
								"Declare provides as an object literal, or a const object literal it names, with a plain key for each schema and no spreads.",
						},
					],
				},
			);
		}
	});
});

/** Fails with the command's own output, so a TypeScript error in a fixture is readable. */
function expectPassed(result: {
	code: number;
	stdout?: string | undefined;
	stderr?: string | undefined;
}) {
	if (result.code !== 0 || result.stderr) {
		throw new Error(`routa check failed:\n${result.stdout ?? ""}${result.stderr ?? ""}`);
	}

	expect(result.code).toBe(0);
}

function servicesProject(files: Record<string, string>): string {
	return project({
		"src/routa.ts":
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
		...files,
	});
}

const ordersServices = `import { defineServices } from "@routa-ts/core";

export interface OrdersServices {
\torders: { opened(): string; count(): number };
}

export interface CheckoutServices {
\tcheckout: { total(): string };
}

export const defineOrdersServices = defineServices<OrdersServices>();
export const defineCheckoutServices = defineServices<CheckoutServices>();
`;

const scopedOrdersRoute = `import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { defineCheckoutServices, defineOrdersServices } from "../../orders/services.js";

const withTenant = createMiddleware({
\tprovides: { tenant: z.string() },
\trun: ({ next }) => next({ tenant: "acme" }),
});

export default createRouteRoot("/orders")({
\tmiddleware: [withTenant],
\tservices: defineOrdersServices(({ ctx }) => {
\t\t// Type assertions only; never called.
\t\tconst typeChecks = () => {
\t\t\t// @ts-expect-error Route-file middleware runs after the route-file factory.
\t\t\tvoid ctx.tenant;
\t\t\t// @ts-expect-error Route-file services are not available to their own factory.
\t\t\tvoid ctx.services.orders;
\t\t};
\t\tvoid typeChecks;
\t\tconst opened = \`\${ctx.region}@\${ctx.services.clock.now()}\`;
\t\treturn { orders: { opened: () => opened, count: () => 2 } };
\t}),
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ opened: z.string(), count: z.number() }) } },
\t\trun: ({ ctx }) => {
\t\t\t// Type assertions only; never called.
\t\t\tconst typeChecks = () => {
\t\t\t\t// @ts-expect-error Another method's services stay with that method.
\t\t\t\tvoid ctx.services.checkout;
\t\t\t};
\t\t\tvoid typeChecks;
\t\t\treturn {
\t\t\t\ttype: "ok",
\t\t\t\tdata: { opened: ctx.services.orders.opened(), count: ctx.services.orders.count() },
\t\t\t};
\t\t},
\t}),
\tpost: createRoute({
\t\tservices: defineCheckoutServices(({ ctx }) => {
\t\t\t// Type assertions only; never called.
\t\t\tconst typeChecks = () => {
\t\t\t\t// @ts-expect-error Method services are not available to their own factory.
\t\t\t\tvoid ctx.services.checkout;
\t\t\t};
\t\t\tvoid typeChecks;
\t\t\tconst total = \`\${ctx.tenant}:\${ctx.services.orders.count()}\`;
\t\t\treturn { checkout: { total: () => total } };
\t\t}),
\t\tresponses: { ok: { status: 200, schema: z.object({ total: z.string(), at: z.string() }) } },
\t\trun: ({ ctx }) => ({
\t\t\ttype: "ok",
\t\t\tdata: { total: ctx.services.checkout.total(), at: ctx.services.clock.now() },
\t\t}),
\t}),
});
`;

/** A project with application services, filesystem middleware, and request-scoped services. */
function scopedServicesProject(files: Record<string, string> = {}): string {
	return servicesProject({
		"src/services.ts": clockContract,
		"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({
\tservices: defineAppServices(() => ({ clock: { now: () => "noon" } })),
});
`,
		"src/routes/middleware.ts": middlewareFile(`export const withRequest = createMiddleware({
\tprovides: { region: z.string() },
\trun: ({ next }) => next({ region: "eu-1" }),
});
`),
		"src/orders/services.ts": ordersServices,
		"src/routes/orders/route.ts": scopedOrdersRoute,
		...files,
	});
}

describe("request-scoped services", () => {
	it("types, generates, and serves route-file and method services", async () => {
		const cwd = scopedServicesProject();

		const check = await run(["check"], { cwd });

		expectPassed(check);
		const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		const orders = 'import("../src/orders/services.js").OrdersServices';
		const checkout = 'import("../src/orders/services.js").CheckoutServices';
		expect(generated).toContain(`\t\t"services": {
			"routeFile": {
				"file": "src/orders/services.ts",
				"name": "OrdersServices",
				"names": [
					"orders"
				]
			},
			"methods": {
				"post": {
					"file": "src/orders/services.ts",
					"name": "CheckoutServices",
					"names": [
						"checkout"
					]
				}
			}
		},`);
		expect(generated).toContain(`export type RoutaFactoryCtxByPath = {
	"/orders": {
		routeFile: {
			"region": string;
			readonly "services": Readonly<RoutaApplicationServices>;
		};
		post: {
			"region": string;
			"tenant": string;
			readonly "services": Readonly<RoutaApplicationServices & ${orders}>;
		};
	};
};`);
		expect(generated).toContain(`		get: {
			"region": string;
			"tenant": string;
			readonly "services": Readonly<RoutaApplicationServices & ${orders}>;
		};
		post: {
			"region": string;
			"tenant": string;
			readonly "services": Readonly<RoutaApplicationServices & ${orders} & ${checkout}>;
		};`);
		expect(generated).toContain("\t\tfactoryCtxByPath: RoutaFactoryCtxByPath;\n");

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const get = await application.fetch(new Request("http://localhost/orders"));
		const post = await application.fetch(
			new Request("http://localhost/orders", { method: "POST" }),
		);

		expect(await get.json()).toEqual({ opened: "eu-1@noon", count: 2 });
		expect(await post.json()).toEqual({ total: "acme:2", at: "noon" });
		await application.dispose();
	}, 30_000);

	it("reads the inline helper form with a contract the route file exports", async () => {
		const cwd = servicesProject({
			"src/routes/reports/route.ts": `import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";

export interface ReportsServices {
\treports: { title(): string };
}

export default createRouteRoot("/reports")({
\tservices: defineServices<ReportsServices>()(({ onCleanup }) => {
\t\tonCleanup(() => {});
\t\treturn { reports: { title: () => "weekly" } };
\t}),
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: ({ ctx }) => ({ type: "ok", data: ctx.services.reports.title() }),
\t}),
});
`,
		});

		expectPassed(await run(["check"], { cwd }));
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'readonly "services": Readonly<import("../src/routes/reports/route.js").ReportsServices>;',
		);

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		expect(await (await application.fetch(new Request("http://localhost/reports"))).json()).toBe(
			"weekly",
		);
		await application.dispose();
	}, 30_000);

	it("reads shorthand services on a route root and on a method", async () => {
		const cwd = servicesProject({
			"src/routes/reports/route.ts": `import {
\tcreateRoute,
\tcreateRouteRoot,
\tdefineServices,
\ttype RequestServicesContext,
} from "@routa-ts/core";
import { z } from "zod";

export interface ReportsServices {
\treports: { title(): string };
}

// A factory outside the route has no placement, so it names its context.
const services = defineServices<ReportsServices>()((_: RequestServicesContext) => ({ reports: { title: () => "weekly" } }));

export default createRouteRoot("/reports")({
\tservices,
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: ({ ctx }) => ({ type: "ok", data: ctx.services.reports.title() }),
\t}),
});
`,
			"src/routes/exports/route.ts": `import {
\tcreateRoute,
\tcreateRouteRoot,
\tdefineServices,
\ttype RequestServicesContext,
} from "@routa-ts/core";
import { z } from "zod";

export interface ExportServices {
\texporter: { format(): string };
}

// A factory outside the route has no placement, so it names its context.
const services = defineServices<ExportServices>()((_: RequestServicesContext) => ({ exporter: { format: () => "csv" } }));

export default createRouteRoot("/exports")({
\tget: createRoute({
\t\tservices,
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: ({ ctx }) => ({ type: "ok", data: ctx.services.exporter.format() }),
\t}),
});
`,
		});

		expectPassed(await run(["check"], { cwd }));
		const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(generated).toContain(
			'readonly "services": Readonly<import("../src/routes/reports/route.js").ReportsServices>;',
		);
		expect(generated).toContain(
			'readonly "services": Readonly<import("../src/routes/exports/route.js").ExportServices>;',
		);

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const fetchJson = async (path: string) =>
			(await application.fetch(new Request(`http://localhost${path}`))).json();
		expect(await fetchJson("/reports")).toBe("weekly");
		expect(await fetchJson("/exports")).toBe("csv");
		await application.dispose();
	}, 30_000);

	it("reports services members it cannot read instead of ignoring them", () => {
		const cwd = servicesProject({
			"src/routes/orders/route.ts": `import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";

export interface OrdersServices {
\torders: string;
}

export interface CheckoutServices {
\tcheckout: string;
}

export default createRouteRoot("/orders")({
\tget services() {
\t\treturn defineServices<OrdersServices>()(() => ({ orders: "" }));
\t},
\tget: createRoute({
\t\t["services"]: defineServices<CheckoutServices>()(() => ({ checkout: "" })),
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: () => ({ type: "ok", data: "" }),
\t}),
});
`,
		});

		expect(
			validateProject(cwd, { write: false }).diagnostics.map(({ code, message }) => ({
				code,
				message,
			})),
		).toEqual([
			{
				code: "ROUTA_SERVICES_UNRESOLVED",
				message:
					"Route-file services in src/routes/orders/route.ts cannot be statically resolved to a service contract.",
			},
			{
				code: "ROUTA_SERVICES_UNRESOLVED",
				message:
					"GET services in src/routes/orders/route.ts cannot be statically resolved to a service contract.",
			},
		]);
	});

	it("warns when a spread or computed key on a route root or method may hide services", () => {
		const cwd = servicesProject({
			"src/routes/orders/route.ts": `import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";

export interface OrdersServices {
\torders: string;
}

export interface CheckoutServices {
\tcheckout: string;
}

export interface PlacedServices {
\tplaced: string;
}

const key = "services";
const extra = () => ({});

export default createRouteRoot("/orders")({
\t...{ services: defineServices<OrdersServices>()(() => ({ orders: "" })) },
\tget: createRoute({
\t\t[key]: defineServices<CheckoutServices>()(() => ({ checkout: "" })),
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: () => ({ type: "ok", data: "" }),
\t}),
\tpost: createRoute({
\t\t...extra(),
\t\tservices: defineServices<PlacedServices>()(() => ({ placed: "" })),
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: () => ({ type: "ok", data: "" }),
\t}),
});
`,
		});
		const validation = validateProject(cwd, { write: false });

		expect(validation.diagnostics).toEqual([]);
		expect(
			validation.warnings.map(({ code, severity, message }) => ({ code, severity, message })),
		).toEqual([
			{
				code: "ROUTA_SERVICES_SPREAD_UNRESOLVED",
				severity: "warning",
				message:
					"Route-file services in src/routes/orders/route.ts may sit in a spread or computed key that cannot be statically read.",
			},
			{
				code: "ROUTA_SERVICES_SPREAD_UNRESOLVED",
				severity: "warning",
				message:
					"GET services in src/routes/orders/route.ts may sit in a spread or computed key that cannot be statically read.",
			},
		]);
	});

	it("reports route-file and method services it cannot follow", () => {
		const cwd = servicesProject({
			"src/routes/orders/route.ts": `import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";

const makeServices = () => () => ({});

export default createRouteRoot("/orders")({
\tservices: makeServices(),
\tget: createRoute({
\t\tservices: defineServices<{ checkout: string }>()(() => ({ checkout: "" })),
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: () => ({ type: "ok", data: "" }),
\t}),
});
`,
		});

		expect(validateProject(cwd, { write: false }).diagnostics).toEqual([
			{
				code: "ROUTA_SERVICES_UNRESOLVED",
				severity: "error",
				message:
					"Route-file services in src/routes/orders/route.ts cannot be statically resolved to a service contract.",
				file: "src/routes/orders/route.ts",
				routePath: "/orders",
				suggestion:
					"Declare `const defineOrdersServices = defineServices<OrdersServices>();` and set `services: defineOrdersServices(factory)`, or write `services: defineServices<OrdersServices>()(factory)`. Each binding must be a const declaration or a relative import.",
			},
			{
				code: "ROUTA_SERVICES_CONTRACT_UNRESOLVED",
				severity: "error",
				message: "Service contract { checkout: string } is not a named interface or type.",
				file: "src/routes/orders/route.ts",
				routePath: "/orders",
				suggestion:
					"Declare the contract as an exported interface and pass its name: defineServices<AppServices>().",
			},
		]);
	});

	it("reports a name that scopes combined for one request both declare", () => {
		const cwd = scopedServicesProject({
			"src/orders/services.ts": ordersServices.replace(
				"checkout: { total(): string };",
				"checkout: { total(): string };\n\torders: { opened(): string; count(): number };\n\tclock: { now(): string };",
			),
		});

		expect(
			validateProject(cwd, { write: false }).diagnostics.map((item) => [item.code, item.message]),
		).toEqual([
			[
				"ROUTA_SERVICES_DUPLICATE",
				'Service "clock" is declared by the application services in src/routa.ts and by the POST services, which run in one request.',
			],
			[
				"ROUTA_SERVICES_DUPLICATE",
				'Service "orders" is declared by the route file\'s services and by the POST services, which run in one request.',
			],
		]);
	});

	it("allows unrelated route files and methods to reuse a name with different types", async () => {
		const unit = (type: string, value: string) => `createRoute({
\t\tservices: defineServices<{ unit: ${type} }>()(() => ({ unit: ${value} })),
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: ({ ctx }) => ({ type: "ok", data: typeof ctx.services.unit }),
\t})`;
		const cwd = servicesProject({
			"src/units.ts": `export interface NumberUnit {\n\tunit: number;\n}\n\nexport interface TextUnit {\n\tunit: string;\n}\n`,
			"src/routes/units/route.ts": `import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";
import type { NumberUnit, TextUnit } from "../../units.js";

export default createRouteRoot("/units")({
\tget: ${unit("NumberUnit", "1").replace("{ unit: NumberUnit }", "NumberUnit")},
\tpost: ${unit("TextUnit", '"one"').replace("{ unit: TextUnit }", "TextUnit")},
});
`,
		});

		expectPassed(await run(["check"], { cwd }));

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const request = (method: string) =>
			application.fetch(new Request("http://localhost/units", { method }));
		expect(await (await request("GET")).json()).toBe("number");
		expect(await (await request("POST")).json()).toBe("string");
		await application.dispose();
	}, 30_000);

	it("generates without executing route files or request factories", async () => {
		const sentinel = join(mkdtempSync(join(tmpdir(), "routa-services-sentinel-")), "executed");
		const cwd = scopedServicesProject({
			"src/routes/orders/route.ts": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "module");\n${scopedOrdersRoute}`,
		});

		const generate = await run(["generate"], { cwd });

		expect(generate.stderr ?? "").toBe("");
		expect(generate.code).toBe(0);
		expect(existsSync(sentinel)).toBe(false);
	});

	it("leaves OpenAPI unchanged when a route adopts request-scoped services", () => {
		const document = generateOpenApi(scopedServicesProject());
		const plain = generateOpenApi(
			scopedServicesProject({
				"src/routes/orders/route.ts": scopedOrdersRoute
					.replace(/\tservices: defineOrdersServices\([\s\S]*?\n\t\}\),\n/, "")
					.replace(/\t\tservices: defineCheckoutServices\([\s\S]*?\n\t\t\}\),\n/, ""),
			}),
		);

		expect(document).toEqual(plain);
		expect(JSON.stringify(document)).not.toMatch(/services|checkout|OrdersServices/i);
	});

	it("refuses request services that routa generate could not read, or no longer finds", async () => {
		const withoutCheckout = scopedOrdersRoute.replace(
			/\t\tservices: defineCheckoutServices\([\s\S]*?\n\t\t\}\),\n/,
			"",
		);
		const generatedThen = async (generated: string, served: string) => {
			const cwd = scopedServicesProject({ "src/routes/orders/route.ts": generated });
			expect((await run(["generate"], { cwd })).code).toBe(0);
			writeFileSync(join(cwd, "src/routes/orders/route.ts"), served);
			return createProjectApplication(cwd, cwd, "dev");
		};

		await expect(generatedThen(scopedOrdersRoute, withoutCheckout)).rejects.toThrow(
			".routa/routes.gen.ts declares POST services, but src/routes/orders/route.ts configures none. Run routa generate.",
		);
		await expect(generatedThen(withoutCheckout, scopedOrdersRoute)).rejects.toThrow(
			"src/routes/orders/route.ts configures POST services that routa generate could not read from source",
		);
	});
});

const requirementsModule = `import { createMiddleware } from "@routa-ts/core";

export interface ClockRequirements {
\tclock: { now(): string };
}

export interface LedgerRequirements {
\tledger: { total(): number };
}

export const defineClockMiddleware = createMiddleware<ClockRequirements>();
`;

const timeMiddleware = `import { z } from "zod";
import { defineClockMiddleware } from "../requirements.js";

export const withTime = defineClockMiddleware({
\trequiresServices: ["clock"],
\tprovides: { time: z.string() },
\trun: ({ ctx, next }) => next({ time: ctx.services.clock.now() }),
});
`;

const ledgerRoute = `import { createMiddleware, createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";
import type { LedgerRequirements } from "../../requirements.js";

export interface LedgerServices {
\tledger: { total(): number; reset(): void };
}

export interface ReceiptServices {
\treceipts: { issue(total: number): string };
}

const withTotal = createMiddleware<LedgerRequirements>()({
\trequiresServices: ["ledger"],
\tprovides: { total: z.number() },
\trun: ({ ctx, next }) => {
\t\t// @ts-expect-error The middleware sees its requirement interface, not the route file's services.
\t\tvoid ctx.services.ledger.reset;
\t\treturn next({ total: ctx.services.ledger.total() });
\t},
});

const withReceipt = createMiddleware<ReceiptServices>()({
\trequiresServices: ["receipts"],
\tprovides: { receipt: z.string() },
\trun: ({ ctx, next }) => next({ receipt: ctx.services.receipts.issue(ctx.total) }),
});

export default createRouteRoot("/ledger")({
\tservices: defineServices<LedgerServices>()(() => ({ ledger: { total: () => 3, reset() {} } })),
\tmiddleware: [withTotal],
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ time: z.string(), total: z.number() }) } },
\t\trun: ({ ctx }) => ({ type: "ok", data: { time: ctx.time, total: ctx.total } }),
\t}),
\tpost: createRoute({
\t\tservices: defineServices<ReceiptServices>()(() => ({
\t\t\treceipts: { issue: (total: number) => \`receipt-\${total}\` },
\t\t})),
\t\tmiddleware: [withReceipt],
\t\tresponses: { ok: { status: 200, schema: z.string() } },
\t\trun: ({ ctx }) => ({ type: "ok", data: ctx.receipt }),
\t}),
});
`;

/**
 * A project whose middleware require services at each position: filesystem middleware requires an
 * application service, route-file middleware a route-file service, and method middleware a
 * method service.
 */
function requirementsProject(files: Record<string, string> = {}): string {
	return servicesProject({
		"src/services.ts": clockContract,
		"src/routa.ts": `import { createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({
\tservices: defineAppServices(() => ({ clock: { now: () => "noon", tick() {} } })),
});
`,
		"src/requirements.ts": requirementsModule,
		"src/routes/middleware.ts": timeMiddleware,
		"src/routes/ledger/route.ts": ledgerRoute,
		...files,
	});
}

describe("middleware service requirements", () => {
	it("types, generates, and serves middleware that requires services at each position", async () => {
		const sentinel = join(mkdtempSync(join(tmpdir(), "routa-requirements-sentinel-")), "executed");
		const cwd = requirementsProject({
			"src/routes/middleware.ts": `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(sentinel)}, "module");\n${timeMiddleware}`,
		});

		const generate = await run(["generate"], { cwd });

		expect(generate.stderr ?? "").toBe("");
		expect(existsSync(sentinel)).toBe(false);
		writeFileSync(join(cwd, "src/routes/middleware.ts"), timeMiddleware);
		expectPassed(await run(["check"], { cwd }));
		const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(generated).toContain(`\t\t\t\t"name": "withTime",
				"requires": [],
				"requiresServices": {
					"file": "src/requirements.ts",
					"name": "ClockRequirements",
					"names": [
						"clock"
					]
				},`);
		const ledger = 'import("../src/routes/ledger/route.js").LedgerServices';
		const receipts = 'import("../src/routes/ledger/route.js").ReceiptServices';
		expect(generated).toContain(`/**
 * Each middleware that requires services, checked against the services available where it runs.
 * TypeScript reports a placement whose services do not satisfy the middleware's requirements.
 */
export type RoutaServiceRequirementChecks = [
	RoutaServicesSatisfy<"withTime in src/routes/middleware.ts", Readonly<RoutaApplicationServices>, import("../src/requirements.js").ClockRequirements>,
	RoutaServicesSatisfy<"withTotal on /ledger", Readonly<RoutaApplicationServices & ${ledger}>, import("../src/requirements.js").LedgerRequirements>,
	RoutaServicesSatisfy<"withReceipt on POST /ledger", Readonly<RoutaApplicationServices & ${ledger} & ${receipts}>, ${receipts}>,
];

type RoutaServicesSatisfy<_TPlacement extends string, TAvailable extends TRequired, TRequired> = TAvailable;
`);

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const get = await application.fetch(new Request("http://localhost/ledger"));
		const post = await application.fetch(
			new Request("http://localhost/ledger", { method: "POST" }),
		);

		expect(await get.json()).toEqual({ time: "noon", total: 3 });
		expect(await post.json()).toBe("receipt-3");
		await application.dispose();
	}, 30_000);

	it("stops a request whose middleware lacks a service at runtime", async () => {
		const events: Array<{ event: string; data?: Record<string, unknown> }> = [];
		Object.assign(globalThis, { routaRequirementEvents: events });
		const cwd = requirementsProject({
			"src/routa.ts": `import { createLogger, createRouta } from "@routa-ts/core";
import { defineAppServices } from "./services.js";

export default createRouta({
\tlogger: createLogger({
\t\tsink: (event) => (globalThis as any).routaRequirementEvents.push(event),
\t}),
\tservices: defineAppServices(() => ({ clock: { now: () => "noon" } })),
});
`,
		});
		expect((await run(["generate"], { cwd })).code).toBe(0);
		// Bypasses routa check: the filesystem middleware now needs a route-file service.
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			timeMiddleware.replace('requiresServices: ["clock"]', 'requiresServices: ["ledger"]'),
		);

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const response = await application.fetch(new Request("http://localhost/ledger"));

		expect(response.status).toBe(500);
		expect(JSON.stringify(await response.json())).not.toContain("ledger");
		// The log carries the request's identity and route, never the error's message.
		expect(events.find((event) => event.event === "http.error")?.data).toEqual({
			requestId: response.headers.get("x-request-id"),
			method: "GET",
			route: "/ledger",
			status: 500,
			code: "unexpected_failure",
			stage: "middleware",
		});
		await application.dispose();
	}, 30_000);
});

describe("middleware service requirements (routa check)", () => {
	it("reports a required service its placement does not provide, at each position", () => {
		const cwd = requirementsProject({
			"src/routes/middleware.ts": `${timeMiddleware}
import { createMiddleware } from "@routa-ts/core";
import type { LedgerRequirements } from "../requirements.js";

export const withLedger = createMiddleware<LedgerRequirements>()({
\trequiresServices: ["ledger"],
\trun: ({ next }) => next(),
});
`,
			"src/routes/ledger/route.ts": ledgerRoute
				.replace("middleware: [withTotal],", "middleware: [withTotal, withReceipt],")
				.replace(
					"\tget: createRoute({\n",
					"\tget: createRoute({\n\t\tmiddleware: [withReceipt],\n",
				),
		});

		expect(
			validateProject(cwd, { write: false }).diagnostics.map(
				({ code, message, file, routePath, suggestion }) => ({
					code,
					message,
					file,
					routePath,
					suggestion,
				}),
			),
		).toEqual([
			{
				code: "ROUTA_SERVICES_UNAVAILABLE",
				message:
					'Filesystem middleware withLedger requires service "ledger", which /ledger does not provide before it runs. The route file\'s services declare it, but their factory runs after this middleware.',
				file: "src/routes/middleware.ts",
				routePath: "/ledger",
				suggestion:
					'Filesystem middleware sees only application services. Declare "ledger" in the application services, or move the middleware into a route file or method that declares it.',
			},
			{
				code: "ROUTA_SERVICES_UNAVAILABLE",
				message:
					'Route-file middleware withReceipt requires service "receipts", which /ledger does not provide before it runs. The POST services declare it, but their factory runs after this middleware.',
				file: "src/routes/ledger/route.ts",
				routePath: "/ledger",
				suggestion:
					'Route-file middleware sees application and route-file services. Declare "receipts" in one of them, or move the middleware into a method that declares it.',
			},
			{
				code: "ROUTA_SERVICES_UNAVAILABLE",
				message:
					'GET middleware withReceipt requires service "receipts", which GET /ledger does not provide before it runs.',
				file: "src/routes/ledger/route.ts",
				routePath: "/ledger",
				suggestion:
					'Method middleware sees application, route-file, and method services. Declare "receipts" in one of them.',
			},
		]);
	});

	it("reports helper-form middleware that claims ctx.services", () => {
		const cwd = requirementsProject({
			"src/routes/middleware.ts": `import { z } from "zod";
import { defineClockMiddleware } from "../requirements.js";

export const withTime = defineClockMiddleware({
\trequiresServices: ["clock"],
\tprovides: { services: z.string() },
\trun: ({ next }) => next({ services: "fake" }),
});
`,
		});

		expect(
			validateProject(cwd, { write: false }).diagnostics.map(({ code, message }) => ({
				code,
				message,
			})),
		).toEqual([
			{
				code: "ROUTA_CONTEXT_RESERVED",
				message:
					"Middleware withTime provides ctx.services, which Routa reserves for injected services.",
			},
			{
				code: "ROUTA_CONTEXT_RESERVED",
				message:
					"Middleware withTime passes ctx.services to next(), which Routa reserves for injected services.",
			},
		]);
	});

	it("checks the run result types of helper-form middleware", () => {
		const cwd = requirementsProject({
			"src/routes/middleware.ts": `import { z } from "zod";
import { defineClockMiddleware } from "../requirements.js";

export const requireFresh = defineClockMiddleware({
\trequiresServices: ["clock"],
\trejects: { stale: { status: 409, schema: z.object({ message: z.string() }) } },
\trun: () => ({ type: "stal", data: { message: "Stale" } }) as never,
});
`,
		});

		expect(
			validateProject(cwd, { write: false })
				.diagnostics.filter(({ code }) => code === "ROUTA_RESULT_TYPE")
				.map(({ message }) => message),
		).toEqual(['Run result type "stal" is not declared.']);
	});

	it("reports requirement interfaces it cannot resolve or read", () => {
		const diagnostics = (requirement: string, declarations = "") =>
			validateProject(
				requirementsProject({
					"src/routes/middleware.ts": `import { createMiddleware } from "@routa-ts/core";
${declarations}
export const withCache = createMiddleware<${requirement}>()({
\trequiresServices: ["cache"],
\trun: ({ next }) => next(),
});
`,
				}),
				{ write: false },
			).diagnostics.map(({ code, message, file }) => ({ code, message, file }));

		expect(diagnostics("{ cache: string }")).toEqual([
			{
				code: "ROUTA_SERVICES_CONTRACT_UNRESOLVED",
				message: "Service requirement { cache: string } is not a named interface or type.",
				file: "src/routes/middleware.ts",
			},
		]);
		expect(
			diagnostics("CacheRequirements", "interface CacheRequirements {\n\tcache: string;\n}\n"),
		).toEqual([
			{
				code: "ROUTA_SERVICES_CONTRACT_UNRESOLVED",
				message:
					"Service requirement CacheRequirements in src/routes/middleware.ts is not exported, so generated types cannot reference it.",
				file: "src/routes/middleware.ts",
			},
		]);
		expect(
			diagnostics(
				"CacheRequirements",
				"export interface CacheRequirements {\n\tcache?: string;\n}\n",
			),
		).toEqual([
			{
				code: "ROUTA_SERVICES_CONTRACT_UNSUPPORTED",
				message: 'Service requirement CacheRequirements declares service "cache" optional.',
				file: "src/routes/middleware.ts",
			},
		]);
	});
});

const unitsModule = `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export interface NumberUnit {
\tunit: number;
}

export interface TextUnit {
\tunit: string;
}

export const withUnit = createMiddleware<NumberUnit>()({
\trequiresServices: ["unit"],
\tprovides: { doubled: z.number() },
\trun: ({ ctx, next }) => next({ doubled: ctx.services.unit * 2 }),
});
`;

const unitRoute = (
	path: string,
	contract: string,
	unit: string,
) => `import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";
import { type ${contract}, withUnit } from "../../units.js";

export default createRouteRoot(${JSON.stringify(path)})({
\tservices: defineServices<${contract}>()(() => ({ unit: ${unit} })),
\tmiddleware: [withUnit],
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.number() } },
\t\trun: ({ ctx }) => ({ type: "ok", data: ctx.doubled }),
\t}),
});
`;

describe("middleware service requirements (TypeScript placement checks)", () => {
	it("reports an incompatible service where it is placed, without unifying unrelated scopes", async () => {
		const cwd = servicesProject({
			"src/units.ts": unitsModule,
			"src/routes/numbers/route.ts": unitRoute("/numbers", "NumberUnit", "2"),
			"src/routes/text/route.ts": unitRoute("/text", "TextUnit", '"two"'),
		});

		const check = await run(["check"], { cwd });
		const output = `${check.stdout ?? ""}${check.stderr ?? ""}`;
		const errors = [...output.matchAll(/\.routa\/routes\.gen\.ts\((\d+),\d+\): error (TS\d+)/g)];

		expect(check.code).toBe(1);
		expect(errors.map((error) => error[2])).toEqual(["TS2344"]);
		expect(output).toContain(
			"Type 'Readonly<TextUnit>' does not satisfy the constraint 'NumberUnit'.\n  Types of property 'unit' are incompatible.",
		);
		const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8").split("\n");
		expect(generated[Number(errors[0]?.[1]) - 1]).toBe(
			'\tRoutaServicesSatisfy<"withUnit on /text", Readonly<import("../src/units.js").TextUnit>, import("../src/units.js").NumberUnit>,',
		);
		expect(generated).toContain(
			'\tRoutaServicesSatisfy<"withUnit on /numbers", Readonly<import("../src/units.js").NumberUnit>, import("../src/units.js").NumberUnit>,',
		);
	}, 30_000);
});

describe("authorization guards with service requirements", () => {
	const authzFiles = (overrides: Record<string, string> = {}) => ({
		"src/services.ts": `import { defineServices } from "@routa-ts/core";

export interface AppServices {
\torderAccess: { mayRead(actorId: string, orderId: string): Promise<boolean>; audit(): void };
}

export const defineAppServices = defineServices<AppServices>();
`,
		"src/routa.ts": `import { bearer, createRouta } from "@routa-ts/core";
import { z } from "zod";
import { defineAppServices } from "./services.js";

export default createRouta({
\tservices: defineAppServices(() => ({
\t\torderAccess: { mayRead: async (actor, order) => actor === "u1" && order === "7", audit() {} },
\t})),
\tauthentication: {
\t\tprincipal: z.object({ type: z.literal("user"), id: z.string() }),
\t\tschemes: {
\t\t\tuserToken: bearer({
\t\t\t\tauthenticate: (token) =>
\t\t\t\t\ttoken === "t" ? { type: "authenticated", principal: { type: "user", id: "u1" } } : { type: "rejected" },
\t\t\t}),
\t\t},
\t},
});
`,
		"src/authz.ts": `import { createAuthorizationMiddleware } from "@routa-ts/core";

export interface OrderAccess {
\torderAccess: { mayRead(actorId: string, orderId: string): Promise<boolean> };
}

export const defineAuthorization = createAuthorizationMiddleware<OrderAccess>();
`,
		"src/routes/middleware.ts": `import { requireAuth } from "@routa-ts/core";
import { defineAuthorization } from "../authz.js";

export const signedIn = requireAuth();
export const mayList = defineAuthorization({
\taction: "orders.list",
\trequiresServices: ["orderAccess"],
\tcheck: ({ ctx }) => ctx.services.orderAccess.mayRead(ctx.auth.principal.id, "7"),
});
`,
		"src/routes/orders/$id/route.ts": `import { createAuthorizationMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import type { OrderAccess } from "../../../authz.js";

const mayRead = createAuthorizationMiddleware<OrderAccess>()({
\taction: "orders.read",
\trequiresServices: ["orderAccess"],
\tinput: { params: z.object({ id: z.string() }) },
\tdenial: {
\t\trejects: { orderNotFound: { status: 404, schema: z.object({ id: z.string() }) } },
\t\tresult: ({ input }) => ({ type: "orderNotFound", data: { id: input.params.id } }),
\t},
\tcheck: ({ input, ctx }) => {
\t\t// @ts-expect-error The guard sees its requirement interface, not the application's.
\t\tvoid ctx.services.orderAccess.audit;
\t\treturn ctx.services.orderAccess.mayRead(ctx.auth.principal.id, input.params.id);
\t},
});

export default createRouteRoot("/orders/:id")({
\tget: createRoute({
\t\tinput: { params: z.object({ id: z.string() }) },
\t\tmiddleware: [mayRead],
\t\tresponses: { ok: { status: 200, schema: z.object({ id: z.string() }) } },
\t\trun: ({ input }) => ({ type: "ok", data: { id: input.params.id } }),
\t}),
});
`,
		...overrides,
	});

	it("generates, checks, and serves named and inline service-consuming guards", async () => {
		const cwd = project(authzFiles());
		expectPassed(await run(["generate"], { cwd }));
		expectPassed(await run(["check"], { cwd }));
		const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(generated).toContain('RoutaServicesSatisfy<"mayList in src/routes/middleware.ts"');
		expect(generated).toContain('RoutaServicesSatisfy<"mayRead on GET /orders/:id"');
		const inline = project(
			authzFiles({
				"src/routes/orders/$id/route.ts": authzFiles()
					["src/routes/orders/$id/route.ts"]!.replace(
						"const mayRead = createAuthorizationMiddleware",
						"const mayRead = 0;\nconst inlineGuard = createAuthorizationMiddleware",
					)
					.replace(
						"middleware: [mayRead]",
						'middleware: [createAuthorizationMiddleware<OrderAccess>()({ requiresServices: ["orderAccess"], check: () => true })]',
					),
			}),
		);
		expect(
			validateProject(inline, { write: false }).routes.flatMap((r) =>
				(r.methodMiddleware.get ?? []).map((m) => m.name),
			),
		).toContain("createAuthorizationMiddleware");
		expect(generated).not.toContain("mayRead(ctx.auth");
		expect(generateOpenApi(cwd).paths?.["/orders/{id}"]?.get).toMatchObject({
			"x-routa-authz": ["orders.list", "orders.read"],
			responses: { "403": {}, "404": {} },
		});

		const { application } = await createProjectApplication(cwd, cwd, "dev");
		const fetch = (id: string) =>
			application.fetch(
				new Request(`http://localhost/orders/${id}`, { headers: { authorization: "Bearer t" } }),
			);
		expect(await (await fetch("7")).json()).toEqual({ id: "7" });
		const denied = await fetch("8");
		expect(denied.status).toBe(404);
		expect(await denied.json()).toEqual({ id: "8" });
		await application.dispose();

		const { createTestApp } = (await import(
			pathToFileURL(join(cwd, ".routa/testing.gen.ts")).href
		)) as {
			createTestApp: (services: unknown) => Promise<{
				request: (path: string, init?: RequestInit) => Promise<Response>;
				dispose(): Promise<void>;
			}>;
		};
		const released: string[] = [];
		const fake = await createTestApp(({ onCleanup }: { onCleanup: (f: () => void) => void }) => {
			onCleanup(() => released.push("fake"));
			return { orderAccess: { mayRead: async () => true, audit() {} } };
		});
		const replaced = await fake.request("/orders/8", { headers: { authorization: "Bearer t" } });
		expect(replaced.status).toBe(200);
		expect(await replaced.json()).toEqual({ id: "8" });
		await fake.dispose();
		expect(released).toEqual(["fake"]);
	}, 30_000);

	it("runs folder middleware from a renamed typed helper, with its requirement", () => {
		const result = validateProject(
			project(
				authzFiles({
					"src/routes/middleware.ts": `import { createMiddleware as define, requireAuth } from "@routa-ts/core";

export interface ClockRequirements {
\tclock: { now(): string };
}

const helper = define<ClockRequirements>();

export const signedIn = requireAuth();
export const legacy = helper({ requiresServices: ["clock"], run: ({ next }) => next() });
`,
				}),
			),
			{ write: false },
		);
		expect(result.diagnostics.map((d) => d.code)).toEqual(["ROUTA_SERVICES_UNAVAILABLE"]);
		expect(
			result.routes
				.flatMap((route) => route.methodMiddleware.get ?? [])
				.find((m) => m.name === "legacy")?.requiresServices?.names,
		).toEqual(["clock"]);
	});

	it("checks a service-bound guard imported through a relative barrel", () => {
		const files = authzFiles({
			"src/barrel.ts": 'export { createAuthorizationMiddleware as policy } from "@routa-ts/core";',
			"src/authz.ts": authzFiles()
				["src/authz.ts"].replace(
					'import { createAuthorizationMiddleware } from "@routa-ts/core";',
					'import { policy } from "./barrel.js";',
				)
				.replace("createAuthorizationMiddleware<OrderAccess>", "policy<OrderAccess>"),
		});
		const result = validateProject(project(files), { write: false });
		expect(result.diagnostics).toEqual([]);
		const guard = result.routes
			.flatMap((route) => route.methodMiddleware.get ?? [])
			.find((m) => m.name === "mayList");
		expect(guard).toMatchObject({ requiresPrincipal: true, permissions: ["orders.list"] });
		const missing = project({
			...files,
			"src/services.ts": files["src/services.ts"].replace("orderAccess", "other"),
			"src/routa.ts": files["src/routa.ts"].replace("orderAccess", "other"),
			"src/routes/orders/$id/route.ts": files["src/routes/orders/$id/route.ts"].replace(
				"middleware: [mayRead]",
				"middleware: []",
			),
		});
		expect(validateProject(missing, { write: false }).diagnostics.map((d) => d.code)).toContain(
			"ROUTA_SERVICES_UNAVAILABLE",
		);
	});

	it("reads the curried helper imported under the name createMiddleware", () => {
		const aliased = authzFiles({
			"src/authz.ts": authzFiles()
				["src/authz.ts"]!.replace(
					'import { createAuthorizationMiddleware } from "@routa-ts/core";',
					'import { createAuthorizationMiddleware as createMiddleware } from "@routa-ts/core";',
				)
				.replace(
					"= createAuthorizationMiddleware<OrderAccess>()",
					"= createMiddleware<OrderAccess>()",
				),
		});
		const result = validateProject(project(aliased), { write: false });
		expect(result.diagnostics).toEqual([]);
		const guard = result.routes
			.flatMap((route) => route.methodMiddleware.get ?? [])
			.find((m) => m.name === "mayList");
		expect(guard).toMatchObject({ requiresPrincipal: true, permissions: ["orders.list"] });
		expect(guard?.rejects[0]?.source).toBe("@routa-ts/core#authorizationDenied");
	});

	it("reads a curried helper bound to a local named createMiddleware", () => {
		const bound = authzFiles({
			"src/authz.ts": authzFiles()["src/authz.ts"]!.replace(
				"export const defineAuthorization = createAuthorizationMiddleware<OrderAccess>();",
				"const createMiddleware = createAuthorizationMiddleware<OrderAccess>();\nexport const defineAuthorization = createMiddleware;",
			),
			"src/routes/middleware.ts": authzFiles()
				["src/routes/middleware.ts"]!.replace(
					"import { defineAuthorization }",
					"import { defineAuthorization as createMiddleware }",
				)
				.replace("defineAuthorization({", "createMiddleware({"),
		});
		const missing = {
			...bound,
			"src/routa.ts": bound["src/routa.ts"]!.replace(
				"\tservices: defineAppServices(() => ({\n",
				"\t/*",
			).replace("audit() {} },\n\t})),\n", "audit() {} } */\n"),
		};
		expect(
			validateProject(project(missing), { write: false }).diagnostics.map((d) => d.code),
		).toContain("ROUTA_SERVICES_UNAVAILABLE");
		const guard = validateProject(project(bound), { write: false })
			.routes.flatMap((route) => route.methodMiddleware.get ?? [])
			.find((m) => m.name === "mayList");
		expect(guard).toMatchObject({ requiresPrincipal: true, permissions: ["orders.list"] });
	});

	it("treats only the core helper as an authorization guard", () => {
		const local = authzFiles({
			"src/routes/orders/$id/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

function createAuthorizationMiddleware<T>() {
\treturn (options: object) => ({ ...options, run: ({ next }: { next: () => unknown }) => next() }) as never as T;
}

export default createRouteRoot("/orders/:id")({
\tget: createRoute({
\t\tmiddleware: [createAuthorizationMiddleware<never>()({ requiresServices: ["orderAccess"], check: () => true })],
\t\tresponses: { ok: { status: 200, schema: z.object({ id: z.string() }) } },
\t\trun: () => ({ type: "ok", data: { id: "1" } }),
\t}),
});
`,
		});
		const codes = validateProject(project(local), { write: false }).diagnostics.map((d) => d.code);
		expect(codes).toContain("ROUTA_MIDDLEWARE_UNRESOLVED");
		expect(codes).not.toContain("ROUTA_PRINCIPAL_REQUIRED");
	});

	it("reports a guard whose service is not available where it runs, or misnames it", async () => {
		const unavailable = authzFiles({
			"src/routa.ts": authzFiles()
				["src/routa.ts"]!.replace("\tservices: defineAppServices(() => ({\n", "\t/*")
				.replace("audit() {} },\n\t})),\n", "audit() {} } */\n"),
		});
		expect(
			validateProject(project(unavailable), { write: false }).diagnostics.map((d) => d.code),
		).toContain("ROUTA_SERVICES_UNAVAILABLE");
		const misnamed = authzFiles({
			"src/routes/middleware.ts": authzFiles()["src/routes/middleware.ts"]!.replace(
				'requiresServices: ["orderAccess"]',
				'requiresServices: ["orders"]',
			),
		});
		const checked = await run(["check"], { cwd: project(misnamed) });
		expect(checked.code).not.toBe(0);
		expect(`${checked.stdout}${checked.stderr}`).toContain("src/routes/middleware.ts");
	});
});
