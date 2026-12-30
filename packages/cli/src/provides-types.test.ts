import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { project } from "../test/project.js";
import { run } from "./index.js";
import { validateProject } from "./project.js";
import { createProjectApplication } from "./runtime.js";

const folder = "src/routes/reports/$reportId/middleware.ts";

const report = `z.object({
	id: z.string().min(1),
	openedAt: z.coerce.date(),
	count: z.string().transform((value) => value.length),
	owner: z.string().optional(),
})`;
const next =
	'run: ({ next }) => next({ report: { id: "r1", openedAt: "2026-01-01", count: "abc" } as never })';

/**
 * `GET /reports/:reportId` below a middleware that provides `ctx.report`. The handler, a later
 * middleware and the assertions in `assertions` use its type.
 */
function reportProject(
	middleware: string,
	assertions = "",
	files: Record<string, string> = {},
): string {
	return project({
		"src/routa.ts":
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
		"src/equal.ts":
			"export type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;\n",
		"src/services.ts": `import { z } from "zod";\n\nexport const Report = ${report};\n`,
		[folder]: `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";
${middleware}
`,
		"src/routes/reports/$reportId/route.ts": `import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import type { Equal } from "../../../equal.js";

const later = createMiddleware({
	requires: ["report"],
	run: ({ ctx, next }) => {
		const read = ctx.report;
		type Read = typeof read;
		${assertions}
		return next();
	},
});

export default createRouteRoot("/reports/:reportId")({
	get: createRoute({
		middleware: [later],
		responses: { ok: { status: 200, schema: z.object({ report: z.unknown() }) } },
		run: ({ ctx }) => {
			const read = ctx.report;
			type Read = typeof read;
			${assertions}
			return { type: "ok", data: { report: read } };
		},
	}),
});
`,
		...files,
	});
}

function providedType(cwd: string): string | undefined {
	const { diagnostics, routes } = validateProject(cwd, { write: false });
	expect(diagnostics).toEqual([]);
	return routes[0]!.middleware[0]!.providesTypes.report;
}

/** Runs `routa check`, which generates metadata and then compiles the project with tsc. */
async function check(cwd: string): Promise<void> {
	const result = await run(["check"], { cwd });
	expect(`${result.stdout}${result.stderr ?? ""}`).not.toContain("error");
	expect(result.code).toBe(0);
}

const equalsImported =
	'const same: Equal<Read, z.output<typeof import("../../../services.js").Report>> = true; void same;';
const equalsValues =
	"const same: Equal<Read, { id: string; openedAt: Date; count: number; owner?: string | undefined }> = true; void same;";

describe("types of context a middleware provides", () => {
	it.each([
		[
			"an imported schema",
			`import { Report } from "../../../services.js";
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
			equalsImported,
		],
		[
			"a renamed import through a barrel",
			`import { Shared as Base } from "../../../barrel.js";
export const withReport = createMiddleware({ provides: { report: Base }, ${next} });`,
			equalsImported,
		],
		[
			"a member of a namespace import",
			`import * as services from "../../../services.js";
export const withReport = createMiddleware({ provides: { report: services.Report }, ${next} });`,
			equalsImported,
		],
		[
			"a default import",
			`import Report from "../../../default.js";
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
			equalsImported,
		],
		[
			"a const the file exports",
			`export const Report = ${report};
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
			equalsValues,
		],
		[
			"a const the file exports by default",
			`const Report = ${report};
export default Report;
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
			equalsValues,
		],
		[
			"a private type the file exports a schema of by default",
			`interface Hidden { id: string; owner?: string }
const Report = z.custom<Hidden>();
export default Report;
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
			"const same: Equal<Read, { id: string; owner?: string }> = true; void same; const id: string = read.id; void id;",
		],
		[
			"a const private to the file",
			`const Report = ${report};
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
			equalsValues,
		],
		[
			"a shorthand key",
			`const report = ${report};
export const withReport = createMiddleware({ provides: { report }, ${next} });`,
			equalsValues,
		],
		[
			"a provides object another module declares",
			`import { provides } from "../../../provided.js";
export const withReport = createMiddleware({ provides, ${next} });`,
			equalsImported,
		],
		[
			"a const derived from an imported schema",
			`import { Report } from "../../../services.js";
const Closed = Report.extend({ closed: z.literal(true) });
export const withReport = createMiddleware({ provides: { report: Closed }, ${next} });`,
			"const same: Equal<Read, { id: string; openedAt: Date; count: number; closed: true; owner?: string | undefined }> = true; void same;",
		],
	])(
		"types %s as its output in handlers and later middleware",
		async (_form, middleware, assertion) => {
			await check(
				reportProject(middleware, assertion, {
					"src/barrel.ts": 'export { Report as Shared } from "./services.js";\n',
					"src/default.ts": 'export { Report as default } from "./services.js";\n',
					"src/provided.ts":
						'import { Report } from "./services.js";\n\nexport const provides = { report: Report };\n',
				}),
			);
		},
	);

	it("types a schema a package exports", async () => {
		await check(
			reportProject(
				`import { Report } from "@acme/schemas";
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
				"const same: Equal<Read, { id: string }> = true; void same;",
				{
					"node_modules/@acme/schemas/package.json": JSON.stringify({
						name: "@acme/schemas",
						type: "module",
						exports: { types: "./index.d.ts", default: "./index.js" },
					}),
					"node_modules/@acme/schemas/index.d.ts":
						'import { z } from "zod";\nexport declare const Report: z.ZodObject<{ id: z.ZodString }>;\n',
					"node_modules/@acme/schemas/index.js":
						'import { z } from "zod";\nexport const Report = z.object({ id: z.string() });\n',
				},
			),
		);
	});

	it("types an authorization policy that requires the value", async () => {
		await check(
			reportProject(
				`import { createAuthorizationMiddleware, requireAuth } from "@routa-ts/core";
import type { Equal } from "../../../equal.js";
import { Report } from "../../../services.js";
export const signedIn = requireAuth();
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });
export const mayRead = createAuthorizationMiddleware({
	requires: ["report"],
	check: ({ ctx }) => {
		const same: Equal<typeof ctx.report, z.output<typeof Report>> = true;
		return same && ctx.report.owner === ctx.auth.principal.id;
	},
});`,
				equalsImported,
				{
					"src/routa.ts": `import { bearer, createRouta } from "@routa-ts/core";
import { z } from "zod";

export default createRouta({
	authentication: {
		principal: z.object({ id: z.string(), type: z.literal("user") }),
		schemes: { userToken: bearer({ authenticate: () => ({ type: "rejected" }) }) },
	},
});
`,
				},
			),
		);
	});

	it("serves the parsed value the type describes", async () => {
		const cwd = reportProject(
			`import { Report } from "../../../services.js";
export const withReport = createMiddleware({ provides: { report: Report }, ${next} });`,
		);
		await check(cwd);
		const { application } = await createProjectApplication(cwd, cwd, "dev");
		onTestFinished(() => application.dispose());
		const response = await application.fetch(new Request("http://localhost/reports/one"));
		expect(await response.json()).toEqual({
			report: { id: "r1", openedAt: "2026-01-01T00:00:00.000Z", count: 3 },
		});
	});

	it.each([
		["z.string()", "string"],
		["z.array(z.boolean()).optional()", "Array<boolean> | undefined"],
		['z.enum(["a", "b"])', '"a" | "b"'],
		["z.unknown()", "unknown"],
		[
			"z.object({ id: z.string(), size: z.number().optional() })",
			'{\n\treadonly "id": string;\n\treadonly "size"?: number | undefined;\n}',
		],
	])("keeps the generated type of the inline schema %s", (schema, type) => {
		expect(
			providedType(
				reportProject(
					`export const withReport = createMiddleware({ provides: { report: ${schema} }, run: ({ next }) => next({ report: null as never }) });`,
				),
			),
		).toBe(type);
	});

	it.each([
		["z.string().min(1)", "string"],
		["z.uuid()", "string"],
		["z.object({ at: z.date() })", '{\n\treadonly "at": Date;\n}'],
		["z.custom<User>()", 'import("../src/user.js").User'],
	])("types the inline schema %s, which was unknown", async (schema, type) => {
		const cwd = reportProject(
			`import type { User } from "../../../user.js";
export type Reader = User;
export const withReport = createMiddleware({ provides: { report: ${schema} }, run: ({ next }) => next({ report: null as never }) });`,
			"",
			{ "src/user.ts": "export interface User { id: string }\n" },
		);

		expect(providedType(cwd)).toBe(type);
		await check(cwd);
	});

	const database = {
		"node_modules/@acme/db/package.json": JSON.stringify({
			name: "@acme/db",
			type: "module",
			types: "./index.d.ts",
		}),
		"node_modules/@acme/db/index.d.ts": "export interface Database { query(): void }\n",
	};
	const provide = (schema: string, before = "", files: Record<string, string> = {}) =>
		reportProject(
			`${before}
export const withReport = createMiddleware({ provides: { report: ${schema} }, run: ({ next }) => next({ report: null as never }) });`,
			"",
			files,
		);

	it.each([
		[
			"a brand",
			'z.object({ id: z.string().brand<"ReportId">() })',
			'{ id: string & import("zod").$brand<"ReportId">; }',
		],
		[
			"any JSON",
			"z.json()",
			'string | number | boolean | import("zod").JSONType[] | { [key: string]: import("zod").JSONType; } | null',
		],
	])("types a private schema of %s", async (_name, schema, type) => {
		const cwd = provide("Report", `const Report = ${schema};`);

		expect(providedType(cwd)).toBe(type);
		await check(cwd);
	});

	it("types private schemas of a template literal and a recursive exported type", async () => {
		const id = provide("Report", "const Report = z.custom<`id-${string}`>();");
		expect(providedType(id)).toBe("`id-${string}`");

		const tree = provide(
			"Report",
			'import type { Tree } from "../../../tree.js";\nconst Report = z.custom<Tree>();',
			{ "src/tree.ts": "export type Tree = { v: string; kids: Tree[] };\n" },
		);
		expect(providedType(tree)).toBe('{ v: string; kids: import("../src/tree.js").Tree[]; }');
		await check(tree);
	});

	it("types a private schema of a Node.js class", async () => {
		const cwd = provide(
			"Report",
			'import { Readable } from "node:stream";\nconst Report = z.instanceof(Readable);',
		);
		const types = join(cwd, "node_modules/@types");
		mkdirSync(types, { recursive: true });
		symlinkSync(
			join(import.meta.dirname, "../../../node_modules/@types/node"),
			join(types, "node"),
			"dir",
		);
		const tsconfig = JSON.parse(readFileSync(join(cwd, "tsconfig.json"), "utf8"));
		tsconfig.compilerOptions.types = ["node"];
		writeFileSync(join(cwd, "tsconfig.json"), JSON.stringify(tsconfig));

		expect(providedType(cwd)).toBe('import("node:stream").Readable');
		await check(cwd);
	});

	it.each([
		["a named schema", 'Report as z.ZodType<Pick<User, "id">>', "{ id: string; }"],
		[
			"an inline schema",
			"z.object({ id: z.string() }) as unknown as z.ZodType<User>",
			'import("../src/user.js").User',
		],
		[
			"a schema inside another",
			"z.array(Report as z.ZodType<User>)",
			'Array<import("../src/user.js").User>',
		],
	])("types %s by its cast", async (_form, schema, type) => {
		const cwd = provide(
			schema,
			'import type { User } from "../../../user.js";\nimport { Report } from "../../../services.js";\nvoid Report;\nexport type Reader = User;',
			{ "src/user.ts": "export interface User { id: string; name?: string }\n" },
		);

		expect(providedType(cwd)).toBe(type);
	});

	it.each([
		["z.optional(z.string())", "string | undefined"],
		["z.object({ id: z.optional(z.string()) })", '{\n\treadonly "id"?: string | undefined;\n}'],
	])("types the function form %s", (schema, type) => {
		expect(providedType(provide(schema))).toBe(type);
	});

	it.each([
		[
			"shares a global's name",
			"interface Response { mine: string }\nconst Report = z.custom<Response>();",
		],
		[
			"comes from a package",
			'import type { Database } from "@acme/db";\nconst Report = z.custom<Database>();',
		],
		[
			"refers to itself",
			"const Report = z.object({ id: z.string(), get kids() { return z.array(Report); } });",
		],
		[
			"has keys its index type does not allow",
			"const Report = z.object({ id: z.string() }).catchall(z.number());",
		],
		[
			"has a private symbol key",
			"const key: unique symbol = Symbol();\nconst Report = z.custom<{ [key]: string }>();",
		],
		[
			"is declared with a private name",
			"interface Hidden { id: string; owner?: string }\nconst Report: z.ZodType<Hidden> = z.object({ id: z.string() });",
		],
		[
			"comes from a const declared with a private name",
			"interface Hidden { id: string; owner?: string }\nconst Base: z.ZodType<Hidden> = z.object({ id: z.string() });\nconst Report = Base;",
		],
		[
			"is cast to a private name",
			"interface Hidden { id: string; owner?: string }\nconst Report = z.object({ id: z.string() }) as z.ZodType<Hidden>;",
		],
		[
			"has a type parameter limited to a private name",
			"interface Response { mine: string }\nconst Report = z.custom<<T extends Response>(value: T) => T>();",
		],
		[
			"has a type parameter limited to an imported name",
			'import type { Database } from "@acme/db";\nconst Report = z.custom<<T extends Database>(value: T) => T>();',
		],
		[
			"has a type parameter that defaults to a private name",
			"interface Response { mine: string }\nconst Report = z.custom<<T = Response>(value: T) => T>();",
		],
		[
			"has a type parameter named like a private type another one defaults to",
			"interface Hidden { id: string }\nconst Report = z.custom<{ first: <Hidden>(value: Hidden) => Hidden; second: <T = Hidden>(value: T) => T }>();",
		],
		[
			"has a private default that shares the name of a global it also uses",
			"interface Date { mine: string }\nconst Report = z.custom<{ first: globalThis.Date; second: <T = Date>(value: T) => T }>();",
		],
		[
			"repeats private schemas too often",
			`${Array.from({ length: 24 }, (_, index) =>
				index === 0
					? "const N0 = z.object({ id: z.string().min(1) });"
					: `const N${index} = z.object({ a: N${index - 1}, b: N${index - 1} });`,
			).join("\n")}\nconst Report = N23;`,
		],
	])("reports a private const whose type %s", (_name, before) => {
		expect(
			validateProject(provide("Report", before, database), { write: false }).diagnostics.map(
				(item) => `${item.code} ${item.suggestion}`,
			),
		).toEqual([`ROUTA_MIDDLEWARE_PROVIDES_UNRESOLVED Export Report from ${folder}.`]);
	});

	it("types a recursive schema the file exports", async () => {
		await check(
			reportProject(
				`export const Report = z.object({ id: z.string(), get kids() { return z.array(Report); } });
export const withReport = createMiddleware({ provides: { report: Report }, run: ({ next }) => next({ report: { id: "a", kids: [] } }) });`,
				"const id: string | undefined = read.kids[0]?.kids[0]?.id; void id;",
			),
		);
	});

	it("refers to shared schemas instead of writing out a type that repeats them", () => {
		const nested = Array.from({ length: 24 }, (_, index) =>
			index === 0
				? "export const N0 = z.object({ id: z.string().min(1) });"
				: `export const N${index} = z.object({ a: N${index - 1}, b: N${index - 1} });`,
		).join("\n");
		const started = performance.now();
		const type = providedType(
			provide(
				"Report",
				'import { N23 } from "../../../nested.js";\nconst Report = z.object({ left: N23, right: N23 });',
				{
					"src/nested.ts": `import { z } from "zod";\n${nested}\n`,
				},
			),
		);

		expect(type).toBe(
			'{\n\treadonly "left": import("@routa-ts/core").SchemaOutput<typeof import("../src/nested.js")["N23"]>;\n\treadonly "right": import("@routa-ts/core").SchemaOutput<typeof import("../src/nested.js")["N23"]>;\n}',
		);
		expect(performance.now() - started).toBeLessThan(5000);
	});

	it("types private schemas nested deeper than TypeScript writes out", async () => {
		const nested = Array.from({ length: 16 }, (_, index) =>
			index === 0
				? "const N0 = z.object({ id: z.string().min(1) });"
				: `const N${index} = z.object({ a: N${index - 1} });`,
		).join("\n");
		const cwd = provide("N15", nested);

		expect(providedType(cwd)).not.toContain("any");
		expect(providedType(cwd)).toContain("id: string");
		await check(cwd);
	});

	it("types a private schema each time another one repeats it", () => {
		const nested = Array.from({ length: 12 }, (_, index) =>
			index === 0
				? "const N0 = z.object({ id: z.string().min(1) });"
				: `const N${index} = z.object({ a: N${index - 1} });`,
		).join("\n");
		const type = providedType(
			provide("Report", `${nested}\nconst Report = z.object({ left: N11, right: N11 });`),
		)!;
		const [left, right] = type.split('readonly "right": ');

		expect(type).not.toContain("unknown");
		expect(left).toContain(right!.slice(0, right!.lastIndexOf(";")));
	});

	it("types a schema nested too deep the same whichever key repeats it first", () => {
		const nested = Array.from({ length: 9 }, (_, index) =>
			index === 0
				? "const N0 = z.object({ id: z.string().min(1) });"
				: `const N${index} = z.object({ a: N${index - 1} });`,
		).join("\n");
		const shallow = "shallow: N8";
		const deep = "deep: z.object({ a: z.object({ b: z.object({ c: N8 }) }) })";
		const lines = (keys: string[]) =>
			providedType(
				provide("Report", `${nested}\nconst Report = z.object({ ${keys.join(", ")} });`),
			)!
				.split("\n")
				.sort();

		expect(lines([shallow, deep]).join("\n")).not.toContain("any");
		expect(lines([shallow, deep])).toEqual(lines([deep, shallow]));
	});

	it.each([
		["<T>(value: T) => T", "<T>(value: T) => T"],
		[
			"<T extends Date, K = T>(run: (value: T) => Promise<K>) => Promise<K>",
			"<T extends Date, K = T>(run: (value: T) => Promise<K>) => Promise<K>",
		],
	])("types a private schema of the generic function %s", async (written, type) => {
		const cwd = provide("Report", `const Report = z.custom<${written}>();`);

		expect(providedType(cwd)).toBe(type);
		await check(cwd);
	});

	it("types a member of an object by the object's cast", async () => {
		const cwd = provide(
			"(registry as { report: z.ZodType<{ id: string; owner?: string }> }).report",
			"export const registry = { report: z.object({ id: z.string() }) };",
		);

		expect(providedType(cwd)).toBe("{ id: string; owner?: string | undefined; }");
		await check(cwd);
	});

	it.each([
		["a named import", 'import type { Report } from "../../../types.js";'],
		["a named import marked as a type", 'import { type Report } from "../../../types.js";'],
		["a default import", 'import type Report from "../../../types.js";'],
	])("types a private schema that shares its name with a type from %s", async (_form, line) => {
		const files = {
			"src/types.ts":
				"export interface Report { id: string }\nexport default interface Other { id: string }\n",
		};
		const cwd = provide("Report", `${line}\nconst Report = z.object({ id: z.string() });`, files);
		expect(providedType(cwd)).toBe("{ id: string; }");
		await check(cwd);

		const parts = provide(
			"Report",
			`${line}\nimport { Hidden } from "../../../hidden.js";\nconst Report = z.object({ hidden: Hidden });`,
			{
				...files,
				"src/hidden.ts":
					'import { z } from "zod";\ninterface Private { id: string }\nexport const Hidden = z.custom<Private>();\n',
			},
		);
		expect(providedType(parts)).toContain('typeof import("../src/hidden.js")["Hidden"]');
		await check(parts);
	});

	it("types a private schema by its own output when the file re-exports the name from a package", async () => {
		const cwd = provide(
			"Report",
			'const Report = z.object({ id: z.string() });\nexport { Report } from "@acme/schemas";',
			{
				"node_modules/@acme/schemas/package.json": JSON.stringify({
					name: "@acme/schemas",
					type: "module",
					exports: { types: "./index.d.ts", default: "./index.js" },
				}),
				"node_modules/@acme/schemas/index.d.ts":
					'import { z } from "zod";\nexport declare const Report: z.ZodObject<{ other: z.ZodNumber }>;\n',
				"node_modules/@acme/schemas/index.js":
					'import { z } from "zod";\nexport const Report = z.object({ other: z.number() });\n',
			},
		);

		expect(providedType(cwd)).toBe("{ id: string; }");
		await check(cwd);
	});

	it("types an optional function as one that may be missing", async () => {
		const cwd = provide("z.custom<() => string>().optional()");
		expect(providedType(cwd)).toBe("(() => string) | undefined");

		const member = provide("z.object({ format: z.custom<() => string>().optional() })");
		expect(providedType(member)).toBe('{\n\treadonly "format"?: (() => string) | undefined;\n}');
		await check(member);
	});

	/** Two folders provide `ctx.report`, with `first` and `second` as its schemas. */
	const providers = (first: string, second: string, read: string) =>
		project({
			"src/routa.ts":
				'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
			"src/schemas.ts": `import { z } from "zod";
export const Sales = z.object({ id: z.string(), total: z.number() });
export const Audit = z.object({ id: z.string(), actor: z.string() });
`,
			"src/later.ts": `import { createMiddleware } from "@routa-ts/core";
export const later = createMiddleware({ requires: ["report"], run: ({ ctx, next }) => { ${read} return next(); } });
`,
			...Object.fromEntries(
				Object.entries({ audits: first, sales: second }).flatMap(([name, schema]) => [
					[
						`src/routes/${name}/middleware.ts`,
						`import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";
import { Audit, Sales } from "../../schemas.js";
void z; void Audit; void Sales;
export const provide = createMiddleware({ provides: { report: ${schema} }, run: ({ next }) => next({ report: null as never }) });
export { later } from "../../later.js";
`,
					],
					[
						`src/routes/${name}/route.ts`,
						`import { createRoute, createRouteRoot } from "@routa-ts/core";
export default createRouteRoot("/${name}")({ get: createRoute({ responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) }) });
`,
					],
				]),
			),
		});

	it("gives middleware every type a required key may have when named schemas differ", async () => {
		await check(providers("Audit", "Sales", "ctx.report.id.trim();"));

		const result = await run(["check"], {
			cwd: providers("Audit", "Sales", "ctx.report.total.toFixed();"),
		});
		expect(result.code).toBe(1);
		expect(`${result.stdout}${result.stderr}`).toContain("Property 'total' does not exist");
	});

	it("keeps the last provider's type for a key only inline schemas give", async () => {
		await check(
			providers(
				"z.object({ id: z.string() })",
				"z.object({ id: z.string(), total: z.number() })",
				"ctx.report.total.toFixed();",
			),
		);
	});

	it("suggests exporting the object that holds a private schema", () => {
		expect(
			validateProject(
				provide(
					"registry.report",
					"interface Hidden { id: string }\nconst registry = { report: z.custom<Hidden>() };",
				),
				{ write: false },
			).diagnostics.map((item) => item.suggestion),
		).toEqual([`Export registry from ${folder}.`]);
	});

	const privateType = "interface Hidden { id: string }\n";

	it("reports a private const whose type no other module can name", () => {
		const { diagnostics } = validateProject(
			reportProject(
				`${privateType}const Report = z.custom<Hidden>();
export const withReport = createMiddleware({ provides: { report: Report }, run: ({ next }) => next({ report: { id: "r1" } }) });`,
			),
			{ write: false },
		);

		expect(diagnostics).toEqual([
			{
				code: "ROUTA_MIDDLEWARE_PROVIDES_UNRESOLVED",
				severity: "error",
				file: folder,
				message:
					"Middleware withReport provides report with schema Report, whose output type generated types cannot name.",
				suggestion: `Export Report from ${folder}.`,
			},
		]);
	});

	it("warns that an inline schema stays unknown when no other module can name its type", () => {
		const { diagnostics, warnings } = validateProject(
			reportProject(
				`${privateType}export const withReport = createMiddleware({ provides: { report: z.custom<Hidden>() }, run: ({ next }) => next({ report: { id: "r1" } }) });`,
			),
			{ write: false },
		);

		expect(diagnostics).toEqual([]);
		expect(warnings).toEqual([
			expect.objectContaining({
				code: "ROUTA_MIDDLEWARE_PROVIDES_UNRESOLVED",
				severity: "warning",
				file: folder,
			}),
		]);
	});
});
