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
