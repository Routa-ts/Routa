import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { project } from "../test/project.js";
import { run } from "./index.js";
import { generateOpenApi } from "./openapi.js";
import { validateProject } from "./project.js";
import { createProjectApplication } from "./runtime.js";

const folder = "src/routes/middleware.ts";
const core = 'import { createMiddleware } from "@routa-ts/core";\n';
/** Middleware that answers every request, so a request shows whether it ran. */
const closed =
	'createMiddleware({ rejects: { gone: { status: 410 } }, run: () => ({ type: "gone" }) })';
const options =
	'const options = { rejects: { gone: { status: 410 } }, run: () => ({ type: "gone" }) } as const;\n';

const shared = `${core}
export const imported = ${closed};
export const make = () => ${closed};
export const registry = { member: ${closed} };
export default ${closed};
`;

function folderProject(source: string, files: Record<string, string> = {}): string {
	return project({
		"src/routa.ts":
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
		"src/shared/guards.ts": shared,
		"src/routes/things/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/things")({
	get: createRoute({ responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) }),
});
`,
		[folder]: source,
		...files,
	});
}

function check(cwd: string) {
	const { diagnostics, routes } = validateProject(cwd, { write: false });
	return {
		diagnostics: diagnostics.map(({ code, message, file }) => ({ code, message, file })),
		chain: routes[0]?.methodMiddleware.get?.map((item) => item.name),
	};
}

async function status(cwd: string): Promise<number> {
	const generated = await run(["generate"], { cwd });
	expect(generated.stderr ?? "").toBe("");
	const { application } = await createProjectApplication(cwd, cwd, "dev");
	onTestFinished(() => application.dispose());
	return (await application.fetch(new Request("http://localhost/things"))).status;
}

describe("folder middleware exports", () => {
	it.each([
		["an alias of a private const", `${core}const audit = ${closed};\nexport const guard = audit;`],
		[
			"an alias of an import",
			'import { imported } from "../shared/guards.js";\nexport const guard = imported;',
		],
		[
			"a renamed constructor",
			`import { createMiddleware as define } from "@routa-ts/core";\nexport const guard = ${closed.replace("createMiddleware", "define")};`,
		],
	])("runs %s, with the metadata of the literal form", async (_form, source) => {
		const cwd = folderProject(source);
		const literal = folderProject(`${core}export const guard = ${closed};`);

		expect(check(cwd)).toEqual({ diagnostics: [], chain: ["guard"] });
		expect(validateProject(cwd, { write: false }).routes).toEqual(
			validateProject(literal, { write: false }).routes,
		);
		expect(generateOpenApi(cwd)).toEqual(generateOpenApi(literal));
		expect(await status(cwd)).toBe(410);
	});

	it.each([
		["options held in a const", `${core}${options}export const guard = createMiddleware(options);`],
		[
			"options a function returns",
			`${core}${options}const build = () => options;\nexport const guard = createMiddleware(build());`,
		],
		["a factory call", 'import { make } from "../shared/guards.js";\nexport const guard = make();'],
		[
			"a destructured export",
			'import { registry } from "../shared/guards.js";\nexport const { member: guard } = registry;',
		],
		[
			"a member of an object",
			'import { registry } from "../shared/guards.js";\nexport const guard = registry.member;',
		],
		[
			"a member of a namespace import",
			'import * as guards from "../shared/guards.js";\nexport const guard = guards.imported;',
		],
		["a re-exported default", 'export { default as guard } from "../shared/guards.js";'],
		[
			"an imported default",
			'import imported from "../shared/guards.js";\nexport { imported as guard };',
		],
		["a conditional", `${core}export const guard = process.env.OFF ? undefined : ${closed};`],
		[
			"a wrapper call that also takes a function",
			`${core}const withLog = <T,>(value: T, log: () => void) => (log(), value);\nexport const guard = withLog(${closed}, () => {});`,
		],
		[
			"a contract object without createMiddleware",
			'export const guard = { rejects: { gone: { status: 410 } }, run: () => ({ type: "gone" }) };',
		],
		[
			"an annotated contract object",
			'import type { AnyMiddlewareContract } from "@routa-ts/core";\nexport const guard: AnyMiddlewareContract = { run: () => ({ type: "gone" }) };',
		],
		["an alias of a let", `${core}let audit = ${closed};\nexport const guard = audit;`],
		["a let alias", `${core}const audit = ${closed};\nexport let guard = audit;`],
		[
			"a value typed any",
			`${core}const build = (): any => ${closed};\nexport const guard = build();`,
		],
	])("refuses %s, which Routa cannot read", (_form, source) => {
		expect(check(folderProject(source)).diagnostics).toEqual([
			{
				code: "ROUTA_MIDDLEWARE_UNRESOLVED",
				file: folder,
				message: expect.stringContaining("guard"),
			},
		]);
	});

	it.each([
		["object", "object"],
		["Record<string, unknown>", "Record<string, unknown>"],
		["a structural type", "{ run?(...args: any[]): unknown }"],
	])("refuses middleware typed as %s, which hides what it is", (_name, type) => {
		const source = `${core}const build = (): ${type} => ${closed};\nexport const guard = build();`;

		expect(check(folderProject(source)).diagnostics).toEqual([
			expect.objectContaining({ code: "ROUTA_MIDDLEWARE_UNRESOLVED", file: folder }),
		]);
	});

	it("refuses requireAuth() guards hidden by a wide type or held in a list", () => {
		for (const tail of [
			"const build = (): object => requireAuth();\nexport const guard = build();",
			"export const guards = [requireAuth()];",
			"export const guards = { signedIn: requireAuth() };",
		]) {
			expect(
				check(
					folderProject(`import { requireAuth } from "@routa-ts/core";\n${tail}`, authenticated),
				).diagnostics,
			).toEqual([
				expect.objectContaining({ code: "ROUTA_AUTH_REQUIREMENT_UNRESOLVED", file: folder }),
			]);
		}
	});

	const authenticated = {
		"src/routa.ts": `import { bearer, createRouta } from "@routa-ts/core";
import { z } from "zod";

export default createRouta({
	authentication: {
		principal: z.object({ id: z.string(), type: z.literal("user") }),
		schemes: { userToken: bearer({ authenticate: () => ({ type: "rejected" }) }) },
	},
});
`,
	};

	it.each([
		[
			"a function returns as any",
			'const make = (): any => ({ requiresPrincipal: true, run: () => ({ type: "ok" }) });\nexport const guard = make();',
		],
		[
			"annotated any",
			'export const guard: any = { requiresPrincipal: true, run: () => ({ type: "ok" }) };',
		],
	])("refuses a principal guard %s, which startup would refuse", (_form, source) => {
		expect(check(folderProject(source, authenticated)).diagnostics).toEqual([
			expect.objectContaining({ code: "ROUTA_MIDDLEWARE_UNRESOLVED", file: folder }),
		]);
	});

	it("refuses a default export of a guard the file also exports by name, as startup does", () => {
		const { diagnostics, chain } = check(
			folderProject(
				'import { createAuthorizationMiddleware, requireAuth } from "@routa-ts/core";\nexport const signedIn = requireAuth();\nexport const mayRead = createAuthorizationMiddleware({ check: () => true });\nexport default mayRead;',
				authenticated,
			),
		);

		expect(chain).toEqual(["signedIn", "mayRead"]);
		expect(diagnostics).toEqual([
			{
				code: "ROUTA_AUTHORIZATION_UNRESOLVED",
				file: folder,
				message:
					"The default export is middleware. Routa reads only named exports, so it would not run.",
			},
		]);
	});

	it("says that an any value may be middleware instead of claiming it is", () => {
		const source = `${core}const build = (): any => ${closed};\nexport const guard = build();`;

		expect(check(folderProject(source)).diagnostics[0]!.message).toBe(
			"Export guard may be middleware. Its type does not say, so Routa cannot tell whether it should run.",
		);
	});

	it("refuses a default export, and says to export it by name", () => {
		for (const source of [
			`${core}export default ${closed};`,
			`${core}const audit = ${closed};\nexport default audit;`,
		]) {
			const { diagnostics } = validateProject(folderProject(source), { write: false });
			expect(diagnostics).toHaveLength(1);
			expect(diagnostics[0]).toMatchObject({ code: "ROUTA_MIDDLEWARE_UNRESOLVED", file: folder });
			expect(diagnostics[0]!.message).toContain("default export");
			expect(diagnostics[0]!.suggestion).toContain("by name");
		}
	});

	it("refuses middleware from a package or path alias, and names the specifier", () => {
		for (const source of [
			'export { guard } from "@acme/guards";',
			'import { guard } from "@acme/guards";\nexport { guard };',
			'import { guard as packaged } from "@acme/guards";\nexport const guard = packaged;',
			'export * from "@acme/guards";',
		]) {
			const cwd = folderProject(source);
			const directory = join(cwd, "node_modules/@acme/guards");
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				join(directory, "package.json"),
				JSON.stringify({ name: "@acme/guards", type: "module", exports: "./index.ts" }),
			);
			writeFileSync(join(directory, "index.ts"), `${core}export const guard = ${closed};\n`);

			const { diagnostics } = check(cwd);
			expect(diagnostics).toEqual([
				{
					code: "ROUTA_MIDDLEWARE_UNRESOLVED",
					file: folder,
					message: expect.stringContaining('"@acme/guards", a package or path alias'),
				},
			]);
		}
	});

	it("refuses an any value a package builds, however the package is imported", () => {
		for (const source of [
			'import { makeGuard } from "@acme/guards";\nexport const guard: any = makeGuard();',
			'import makeGuard from "@acme/guards";\nexport const guard: any = makeGuard();',
			'import * as acme from "@acme/guards";\nexport const guard: any = acme.makeGuard();',
			'import { makeGuard } from "@acme/guards";\nconst built: any = makeGuard();\nexport const guard: any = built;',
			'import * as acme from "@acme/guards";\nexport const guard: any = acme["makeGuard"]();',
			'import { makeGuard } from "@acme/guards";\nconst make = makeGuard;\nexport const guard: any = make();',
			'import { makeGuard } from "@acme/guards";\nconst make = () => makeGuard();\nexport const guard: any = make();',
			'import { makeGuard } from "@acme/guards";\nexport const guard: any = process.env.OFF ? undefined : makeGuard();',
			'import { guards } from "@acme/guards";\nexport const { guard }: any = guards;',
			'export const { guard }: any = await import("@acme/guards");',
			'const { guards } = await import("../shared/barrel.js");\nexport const guard: any = guards.guard;',
			'import { guards } from "../shared/barrel.js";\nexport const guard: any = guards.guard;',
		]) {
			const cwd = folderProject(source, {
				"node_modules/@acme/guards/package.json": JSON.stringify({
					name: "@acme/guards",
					type: "module",
					exports: "./index.ts",
				}),
				"node_modules/@acme/guards/index.ts": `${core}export const makeGuard = () => ${closed};\nexport const guards = { guard: makeGuard() };\nexport default makeGuard;\n`,
				"src/shared/barrel.ts": 'export { guards } from "@acme/guards";\n',
			});

			expect(check(cwd).diagnostics).toEqual([
				{
					code: "ROUTA_MIDDLEWARE_UNRESOLVED",
					file: folder,
					message:
						'Export guard from "@acme/guards" may be middleware. Its type does not say, so Routa cannot tell whether it should run.',
				},
			]);
		}
	});

	it("follows a relative namespace import to the member an any value uses", () => {
		const local = 'import * as local from "../shared/guards.js";\n';
		for (const value of ["local.make()", 'local["make"]()'])
			expect(
				check(folderProject(`${local}export const guard: any = ${value};`)).diagnostics,
			).toEqual([expect.objectContaining({ code: "ROUTA_MIDDLEWARE_UNRESOLVED", file: folder })]);

		expect(
			check(
				folderProject(`${local}export const limit: any = local.limit;`, {
					"src/shared/guards.ts": `${shared}export const limit = 3;\n`,
				}),
			).diagnostics,
		).toEqual([]);
	});

	it.each([
		[
			"a default import",
			'import make from "../shared/make.js";\nexport const guard: any = make();',
		],
		[
			"a namespace's default",
			'import * as local from "../shared/make.js";\nexport const guard: any = local.default();',
		],
		[
			"a default imported by name",
			'import { default as make } from "../shared/make.js";\nexport const guard: any = make();',
		],
		[
			"a default re-exported under a name",
			'import { make } from "../shared/barrel.js";\nexport const guard: any = make();',
		],
		[
			"a spread of middleware",
			`${core}const audit = ${closed};\nexport const guard: any = { ...audit };`,
		],
	])("refuses an any value built from %s", (_form, source) => {
		for (const make of [
			`${core}export default () => ${closed};\n`,
			`${core}export default function () { return ${closed}; }\n`,
			`${core}const make = () => ${closed};\nexport default make;\n`,
		])
			expect(
				check(
					folderProject(source, {
						"src/shared/make.ts": make,
						"src/shared/barrel.ts": 'export { default as make } from "./make.js";\n',
					}),
				).diagnostics,
			).toEqual([expect.objectContaining({ code: "ROUTA_MIDDLEWARE_UNRESOLVED", file: folder })]);
	});

	it("refuses a re-exported default typed any when it is middleware or cannot be found", () => {
		const guard = `${core}const guard: any = ${closed};\nexport default guard;\n`;
		for (const [source, files] of [
			['export { default as guard } from "../shared/guard.js";', {}],
			['import guard from "../shared/guard.js";\nexport { guard };', {}],
			[
				'export { guard } from "../shared/barrel.js";',
				{ "src/shared/barrel.ts": 'export { default as guard } from "./guard.js";\n' },
			],
			[
				'export { default as guard } from "../shared/barrel.js";',
				{ "src/shared/barrel.ts": 'export { default } from "./guard.js";\n' },
			],
		] as Array<[string, Record<string, string>]>)
			expect(
				check(folderProject(source, { "src/shared/guard.ts": guard, ...files })).diagnostics,
			).toEqual([expect.objectContaining({ code: "ROUTA_MIDDLEWARE_UNRESOLVED", file: folder })]);

		expect(
			check(
				folderProject('export { default as settings } from "../shared/settings.js";', {
					"src/shared/settings.ts":
						'const settings: any = JSON.parse("{}");\nexport default settings;\n',
				}),
			).diagnostics,
		).toEqual([]);
	});

	it("leaves factories and registries typed any alone, except one that holds requireAuth()", () => {
		const packaged = {
			"node_modules/@acme/guards/package.json": JSON.stringify({
				name: "@acme/guards",
				type: "module",
				exports: "./index.ts",
			}),
			"node_modules/@acme/guards/index.ts": `${core}export const makeGuard = () => ${closed};\n`,
		};
		const source = `import { makeGuard } from "@acme/guards";
export const factory: any = () => makeGuard();
export const registry: any = { guard: makeGuard() };
export const list: any = [makeGuard()];
`;
		expect(check(folderProject(source, packaged)).diagnostics).toEqual([]);

		expect(
			check(
				folderProject(
					'import { requireAuth } from "@routa-ts/core";\nexport const guards: any = { signedIn: requireAuth() };\nexport const build: any = () => requireAuth();',
					authenticated,
				),
			).diagnostics,
		).toEqual([
			expect.objectContaining({
				code: "ROUTA_AUTH_REQUIREMENT_UNRESOLVED",
				message: expect.stringContaining("exports guards"),
			}),
		]);
	});

	it("leaves any values alone when only Node.js, Zod or a type comes from outside", () => {
		const source = `import { readFileSync } from "node:fs";
import { z } from "zod";
import type { Config } from "@acme/config";
const read = (): any => JSON.parse(readFileSync("config.json", "utf8")) as Config;
export const config = read();
export const flags: any = z.any().parse({});
`;

		expect(check(folderProject(source)).diagnostics).toEqual([]);
	});

	it("leaves a schema alone when its package is not installed, which tsc reports", () => {
		const source =
			'import { object } from "@acme/missing";\nexport const Schema = object({});\nexport const Alias = object;';

		expect(check(folderProject(source))).toEqual({ diagnostics: [], chain: [] });
	});

	it("names every package an export * could take the middleware from", () => {
		const cwd = folderProject('export * from "@acme/tools";\nexport * from "@acme/guards";');
		for (const [name, source] of [
			["tools", "export const version = 1;\n"],
			["guards", `${core}export const guard = ${closed};\n`],
		] as const) {
			const directory = join(cwd, "node_modules/@acme", name);
			mkdirSync(directory, { recursive: true });
			writeFileSync(
				join(directory, "package.json"),
				JSON.stringify({ name: `@acme/${name}`, type: "module", exports: "./index.ts" }),
			);
			writeFileSync(join(directory, "index.ts"), source);
		}

		expect(check(cwd).diagnostics[0]!.message).toContain(
			'from "@acme/tools" or "@acme/guards", a package or path alias',
		);
	});

	it("runs middleware once when the file also exports an alias or default of it", async () => {
		for (const tail of [
			"export const legacy = guard;",
			"export var legacy = guard;",
			"export default guard;",
		]) {
			const cwd = folderProject(`${core}export const guard = ${closed};\n${tail}`);
			expect(check(cwd)).toEqual({ diagnostics: [], chain: ["guard"] });
		}
	});

	it("leaves exports that are not middleware alone", async () => {
		const cwd = folderProject(
			`${core}import { z } from "zod";
import { registry as imported } from "../shared/guards.js";

interface Requirements { audit: { write(): void } }
const parsed = (): any => JSON.parse("{}");

export const settings = { limit: 3, run: true };
export const job = { name: "sweep", run: (name: string) => name };
export const cleanup = { requires: ["db"], run: async () => {} };
export const importPage = { run: async (page: { next?: string }) => page.next };
export const Schema = z.object({ id: z.string() });
export type Schema = z.infer<typeof Schema>;
export const make = () => ${closed};
export const define = createMiddleware<Requirements>();
export const registry = imported;
export const list = [imported.member];
export const config = parsed();
export * as guards from "../shared/guards.js";
export function helper() { return ${closed}; }
export class Store { run() { return 1; } }
export enum Mode { On }
`,
		);

		expect(check(cwd)).toEqual({ diagnostics: [], chain: [] });
		expect(await status(cwd)).toBe(204);
	});
});

describe("middleware contract fields", () => {
	const contract = (fields: string, before = "") =>
		`${core}${before}
export const session = createMiddleware({ provides: { session: z.string() }, run: ({ next }) => next({ session: "s" }) });
export const guard = createMiddleware({ ${fields}, run: ({ next }) => next() });
`.replace("\n", '\nimport { z } from "zod";\n');
	const documented = (cwd: string) => {
		const operation = (generateOpenApi(cwd) as Record<string, any>).paths["/things"].get;
		return { permissions: operation["x-routa-authz"], security: operation.security };
	};

	it.each([
		["const lists", "openapi: { permissions, security }"],
		["a const openapi object", "openapi"],
		["const names in the list", "openapi: { permissions: [read], security: [scheme] }"],
	])("documents permissions and security given as %s", (_form, fields) => {
		const cwd = folderProject(
			contract(
				fields,
				`const read = "audit.read";
const scheme = { session: [] };
const permissions = [read] as const;
const security = [scheme];
const openapi = { permissions, security };
`,
			),
			{ "src/shared/unused.ts": "export {};\n" },
		);

		expect(check(cwd).diagnostics).toEqual([]);
		expect(documented(cwd)).toEqual({
			permissions: ["audit.read"],
			security: [{ session: [] }],
		});
	});

	it("reads lists that spread other const lists", () => {
		const cwd = folderProject(
			contract(
				"openapi: { permissions }",
				'const read = ["audit.read"];\nconst permissions = [...read, "audit.write"];\n',
			),
		);

		expect(check(cwd).diagnostics).toEqual([]);
		expect(documented(cwd).permissions).toEqual(["audit.read", "audit.write"]);
	});

	it("reads repeated spreads once and refuses lists that spread each other", () => {
		const doubled = Array.from({ length: 24 }, (_, index) =>
			index === 0
				? "const p0: string[] = [];"
				: `const p${index} = [...p${index - 1}, ...p${index - 1}];`,
		).join("\n");
		const started = performance.now();
		expect(
			check(folderProject(contract("openapi: { permissions: p23 }", doubled))).diagnostics,
		).toEqual([]);
		expect(performance.now() - started).toBeLessThan(2000);

		expect(
			check(
				folderProject(
					contract(
						"openapi: { permissions: left }",
						"const left: string[] = [...right];\nconst right: string[] = [...left];\n",
					),
				),
			).diagnostics,
		).toEqual([
			expect.objectContaining({ message: "Cannot read permissions of middleware guard." }),
		]);
	});

	it("documents permissions an imported const lists", () => {
		const cwd = folderProject(
			contract(
				"openapi: { permissions: auditPermissions }",
				'import { auditPermissions } from "../shared/permissions.js";\n',
			),
			{ "src/shared/permissions.ts": 'export const auditPermissions = ["audit.read"];\n' },
		);

		expect(check(cwd).diagnostics).toEqual([]);
		expect(documented(cwd).permissions).toEqual(["audit.read"]);
	});

	it("reads a const a module names undefined, and refuses to spread the real one", () => {
		const shadowed = folderProject(
			contract("openapi: { permissions: undefined }", 'const undefined = ["audit.read"];\n'),
		);
		expect(check(shadowed).diagnostics).toEqual([]);
		expect(documented(shadowed).permissions).toEqual(["audit.read"]);

		const spread = folderProject(
			contract("openapi: { permissions: [...absent] }", "const absent: any = undefined;\n"),
		);
		expect(check(spread).diagnostics).toEqual([
			expect.objectContaining({ message: "Cannot read permissions of middleware guard." }),
		]);
	});

	it("reads a field set to undefined as omitted", () => {
		const cwd = folderProject(
			contract("requires: undefined, openapi: { security: undefined, permissions: undefined }"),
		);

		expect(check(cwd)).toEqual({ diagnostics: [], chain: ["session", "guard"] });
		expect(check(folderProject(contract("openapi: undefined"))).diagnostics).toEqual([]);
		for (const fields of [
			"requires: absent",
			"openapi: absent",
			"openapi: { permissions: absent }",
		])
			expect(
				check(folderProject(contract(fields, "const absent = undefined;\n"))).diagnostics,
			).toEqual([]);
	});

	it("checks the order of requirements a const lists", () => {
		const { diagnostics } = check(
			folderProject(contract("requires", 'const requires = ["tenant"] as const;\n')),
		);

		expect(diagnostics.map((item) => item.code)).toEqual(["ROUTA_MIDDLEWARE_ORDER"]);
	});

	it.each([
		["permissions", "openapi: { permissions: list() }"],
		["permissions", "openapi: { permissions: [...list()] }"],
		["permissions", "openapi: { permissions: mutable }"],
		["security", "openapi: { security: schemes() }"],
		["security", "openapi: { security: [{ [list()[0]!]: [] }] }"],
		["openapi", "openapi: document()"],
		["openapi", "openapi: { ...document() }"],
		["openapi", 'get openapi() { return { permissions: ["audit.read"] }; }'],
		["requires", "requires: list() as never"],
	])("refuses %s it cannot read in { %s }", (field, fields) => {
		const { diagnostics } = check(
			folderProject(
				contract(
					fields,
					`const list = () => ["audit.read"];
const schemes = () => [{ session: [] }];
const document = () => ({ permissions: list() });
let mutable = ["audit.read"];
`,
				),
			),
		);

		expect(diagnostics).toEqual([
			{
				code: "ROUTA_MIDDLEWARE_UNRESOLVED",
				file: folder,
				message: `Cannot read ${field} of middleware guard.`,
			},
		]);
	});
});

describe("middleware contract spreads", () => {
	const spread = (value: string) =>
		folderProject(
			`${core}const base = ${value};\nexport const guard = createMiddleware({ ...base, rejects: {}, run: ({ next }) => next() });`,
		);

	it.each(["openapi", "requires", "provides", "input"])(
		"refuses a spread that sets %s, which Routa does not read",
		(field) => {
			const { diagnostics } = check(
				spread(`{ ${field}: ${field === "requires" ? "[]" : "{}"} } as const`),
			);

			expect(diagnostics).toEqual([
				{
					code: "ROUTA_MIDDLEWARE_UNRESOLVED",
					file: folder,
					message: `Cannot read ${field} of middleware guard.`,
				},
			]);
		},
	);

	it("reads a field written after a spread that also sets it", () => {
		const source = `${core}const base = { openapi: { permissions: ["base"] } };
export const guard = createMiddleware({ ...base, openapi: { permissions: ["own"] }, rejects: {}, run: ({ next }) => next() });`;
		const { diagnostics, routes } = validateProject(folderProject(source), { write: false });

		expect(diagnostics).toEqual([]);
		expect(routes[0]!.middleware[0]!.permissions).toEqual(["own"]);
	});

	it("accepts a spread that sets no contract field Routa reads", () => {
		expect(check(spread("{}"))).toEqual({ diagnostics: [], chain: ["guard"] });
	});
});
