import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { project } from "../test/project.js";
import { run } from "./index.js";
import { generateOpenApi } from "./openapi.js";
import type { RouteMetadata } from "./project.js";
import { createProjectApplication } from "./runtime.js";

function middlewareProject(files: Record<string, string>) {
	return project({
		"src/routa.ts":
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({ port: 3000 });\n',
		...files,
	});
}

function generatedRoutes(cwd: string): RouteMetadata[] {
	const generated = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
	const routes = /export const routaRoutes = ([\s\S]*?) as const;/.exec(generated);
	if (!routes) throw new Error("Missing routaRoutes in generated metadata");
	return JSON.parse(routes[1]) as RouteMetadata[];
}

describe("middleware contracts", () => {
	it("typechecks middleware requires against provided ctx keys", async () => {
		const cwd = middlewareProject({
			"src/middleware/permissions.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const withProjectPermissions = createMiddleware({
\trequires: ["requiredUser"],
\tprovides: {
\t\tprojectPermissions: z.object({
\t\t\tcanRead: z.boolean(),
\t\t}),
\t},
});
`,
			"src/routes/status/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stdout).toContain("Running TypeScript check: tsc -p tsconfig.json --noEmit");
		expect(result.stderr).toContain("TypeScript check failed.");
		expect(result.stdout).toContain("requiredUser");
	});

	it("reports middleware order diagnostics when requirements are missing", async () => {
		const cwd = middlewareProject({
			"src/routes/(private)/middleware.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const requireAuth = createMiddleware({
\trequires: ["db"],
\tprovides: {
\t\tuser: z.unknown(),
\t},
});
`,
			"src/routes/(private)/users/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";

const requirePermission = createMiddleware({
\trequires: ["user"],
});

export default createRouteRoot("/users")({
\tmiddleware: [requirePermission],
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_MIDDLEWARE_ORDER");
		expect(result.stderr).toContain("requires ctx.db");
	});

	it("treats the request identity and logger as provided to every middleware", async () => {
		const cwd = middlewareProject({
			"src/routes/middleware.ts": `import { createMiddleware } from "@routa-ts/core";

export const audit = createMiddleware({
\trequires: ["requestId", "correlationId", "logger", "signal"],
\trun: ({ctx,next})=>{
\t\tconst signal: AbortSignal = ctx.signal;
\t\t// @ts-expect-error A requirement does not grant write access.
\t\tctx.signal = signal;
\t\treturn next();
\t},
});
`,
			"src/routes/status/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/status")({
\tget: createRoute({ responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) }),
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.stderr ?? "").toBe("");
		expect(result.code).toBe(0);
	});

	it("reports middleware that cannot be statically resolved", async () => {
		const cwd = middlewareProject({
			"src/routes/users/route.ts": `import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const loadUserResource = createMiddleware({
\tprovides: {
\t\tuserResource: z.unknown(),
\t},
});

const commonMiddleware = [loadUserResource];

export default createRouteRoot("/users")({
\tmiddleware: [...commonMiddleware],
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.unknown(),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: null }),
\t}),
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_MIDDLEWARE_UNRESOLVED");
		expect(result.stderr).toContain("...commonMiddleware");
	});

	it("injects middleware rejection responses into route metadata", async () => {
		const cwd = middlewareProject({
			"src/routes/users/route.ts": `import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const requireAuth = createMiddleware({
\tprovides: {
\t\tuser: z.unknown(),
\t},
\trejects: {
\t\tunauthorized: {
\t\t\tstatus: 401,
\t\t\tschema: z.object({ message: z.string() }),
\t\t},
\t},
});

export default createRouteRoot("/users")({
\tmiddleware: [requireAuth],
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.unknown(),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: null }),
\t}),
});
`,
		});

		const declared = await run(["check"], { cwd });

		expect(declared.code).toBe(0);
		const metadata = generatedRoutes(cwd);
		expect(metadata[0].responses.get).toEqual([200, 401]);
		expect(metadata[0].middleware[0].rejects).toEqual([
			{
				type: "unauthorized",
				status: 401,
				schema: "z.object({ message: z.string() })",
			},
		]);
	});

	it("keeps route middleware first in either property order and isolates method chains", async () => {
		const root = "middleware: [loadUserResource],";
		const patch = (chain: string) => `patch: createRoute({
		middleware: [${chain}],
		responses: { success: { status: 200, schema: z.unknown() } },
		run: () => ({ type: "success", data: null }),
	}),`;
		const guarded = patch("requirePermission");
		const routes = {
			"users/$id": `${root}\n\t${guarded}`,
			"groups/$id": `${guarded}\n\t${root}`,
			users: `get: createRoute({
		responses: { success: { status: 200, schema: z.unknown() } },
		run: () => ({ type: "success", data: null }),
	}),
	${patch("loadUserResource, requirePermission")}`,
		};

		const files: Record<string, string> = {};
		for (const [folder, methods] of Object.entries(routes)) {
			files[`src/routes/${folder}/route.ts`] =
				`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const loadUserResource = createMiddleware({
	provides: { userResource: z.unknown() },
});
const requirePermission = createMiddleware({
	requires: ["userResource"],
	provides: { permission: z.unknown() },
});

export default createRouteRoot("/${folder.replace("$", ":")}")({
	${methods}
});
`;
		}

		const cwd = middlewareProject(files);
		const result = await run(["check"], { cwd });
		expect(result).toMatchObject({ code: 0 });
		const metadata = generatedRoutes(cwd);
		const load = { name: "loadUserResource", provides: ["userResource"] };
		const permission = { name: "requirePermission", provides: ["permission"] };
		const patchChain = [load, permission];
		expect(metadata).toMatchObject([
			{ path: "/groups/:id", middleware: [load], methodMiddleware: { patch: patchChain } },
			{ path: "/users", middleware: [], methodMiddleware: { get: [], patch: patchChain } },
			{ path: "/users/:id", middleware: [load], methodMiddleware: { patch: patchChain } },
		]);
	});

	it("applies route-local middleware to all methods and method middleware only to that method", async () => {
		const cwd = middlewareProject({
			"src/middleware/context.ts": `import { createMiddleware } from "@routa-ts/core";

export const withRouteCtx = createMiddleware({
\tprovides: {
\t\trouteCtx: {} as any,
\t},
\trun: async ({ next }) => next({ routeCtx: { label: "all" } }),
});

export const withGetCtx = createMiddleware({
\trequires: ["routeCtx"],
\tprovides: {
\t\tgetCtx: {} as any,
\t},
\trun: async ({ next }) => next({ getCtx: { label: "get" } }),
});
`,
			"src/routes/users/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { withGetCtx, withRouteCtx } from "../../middleware/context.js";

const route = createRouteRoot("/users");

export default route({
\tmiddleware: [withRouteCtx],
\tget: createRoute({
\t\tmiddleware: [withGetCtx],
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ label: z.string() }),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: { label: "get" } }),
\t}),
\tpost: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 201,
\t\t\t\tschema: z.object({ label: z.string() }),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: { label: "post" } }),
\t}),
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = generatedRoutes(cwd);
		expect(metadata[0].middleware.map((item) => item.name)).toEqual(["withRouteCtx"]);
		expect(metadata[0].methodMiddleware.get.map((item) => item.name)).toEqual([
			"withRouteCtx",
			"withGetCtx",
		]);
		expect(metadata[0].methodMiddleware.post.map((item) => item.name)).toEqual(["withRouteCtx"]);

		const { routes, application } = await createProjectApplication(cwd, cwd, "dev");
		onTestFinished(() => application.dispose());
		const getRoute = routes.find((route) => route.method === "get");
		const postRoute = routes.find((route) => route.method === "post");

		expect(getRoute?.contract.middleware).toHaveLength(2);
		expect(postRoute?.contract.middleware).toHaveLength(1);
	});

	it("loads filesystem middleware exported under an alias, locally or through a re-export", async () => {
		const cwd = middlewareProject({
			"src/middleware/audit.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

const Problem = z.object({ message: z.string() });

const hidden = createMiddleware({
\trejects: { unaudited: { status: 409, schema: Problem } },
\trun: async ({ next }) => next({}),
});

export { hidden as audit };
`,
			"src/routes/middleware.ts": `import { createMiddleware } from "@routa-ts/core";

const local = createMiddleware({ run: async ({ next }) => next({}) });

export { local as extraGuard };
export { audit as auditTrail } from "../middleware/audit.js";
`,
			"src/routes/users/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.stderr ?? "").toBe("");
		expect(result.code).toBe(0);
		const metadata = generatedRoutes(cwd);
		expect(metadata[0].middleware.map((item) => [item.file, item.name])).toEqual([
			["src/routes/middleware.ts", "extraGuard"],
			["src/routes/middleware.ts", "auditTrail"],
		]);
		expect(
			(generateOpenApi(cwd).paths as Record<string, Record<string, { responses: object }>>)[
				"/users"
			].get.responses,
		).toHaveProperty("409.content.application/json.schema.properties.message");

		const { routes, application } = await createProjectApplication(cwd, cwd, "dev");
		onTestFinished(() => application.dispose());

		expect(routes[0]?.contract.middleware).toHaveLength(2);
	});

	it("rejects malformed generated middleware exports at runtime", async () => {
		const cwd = middlewareProject({
			"src/routes/middleware.ts": `export const withTenant = {};
`,
			"src/routes/users/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: {} as any,
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
			".routa/routes.gen.ts": `export const routaRoutes = [
\t{
\t\tfile: "src/routes/users/route.ts",
\t\tpath: "/users",
\t\tmethods: ["GET"],
\t\tresponses: { get: [200] },
\t\tinputs: { get: { params: false, query: false, headers: false, cookies: false, body: false } },
\t\tmiddleware: [],
\t\tmethodMiddleware: {
\t\t\tget: [
\t\t\t{
\t\t\t\tfile: "src/routes/middleware.ts",
\t\t\t\tname: "withTenant",
\t\t\t\trequires: [],
\t\t\t\tprovides: [],
\t\t\t\tprovidesTypes: {},
\t\t\t\trejects: [],
\t\t\t},
\t\t\t],
\t\t},
\t\tctx: [],
\t\tgroups: [],
\t\tsegments: ["users"],
\t},
] as const;
`,
		});

		await expect(createProjectApplication(cwd, cwd, "dev")).rejects.toThrow(
			"Middleware withTenant was not exported by src/routes/middleware.ts.",
		);
	});

	it("parses middleware contracts with nested input schemas", async () => {
		const cwd = middlewareProject({
			"src/routes/middleware.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const withTenant = createMiddleware({
\tinput: {
\t\theaders: z.object({
\t\t\t"x-tenant-id": z.string(),
\t\t}),
\t},
\tprovides: {
\t\ttenant: z.string(),
\t},
});
`,
			"src/routes/users/route.ts": `import { createMiddleware, createRouteRoot } from "@routa-ts/core";

const requireTenant = createMiddleware({
\trequires: ["tenant"],
});

export default createRouteRoot("/users")({
\tmiddleware: [requireTenant],
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"tenant"');
	});

	it("types handler ctx through createRouteRoot path lookup", async () => {
		const cwd = middlewareProject({
			"src/routes/middleware.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const withDb = createMiddleware({
\tprovides: {
\t\tdb: z.object({
\t\t\tquery: z.string(),
\t\t}),
\t},
\trun: async ({ next }) => {
\t\treturn next({
\t\t\tdb: {
\t\t\t\tquery: "select 1",
\t\t\t},
\t\t});
\t},
});
`,
			"src/routes/users/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const route = createRouteRoot("/users");

export default route({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: ({ ctx }) => {
\t\t\treturn { type: "success", data: { ok: ctx.db.query.length > 0 } };
\t\t},
\t}),
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'declare module "@routa-ts/core"',
		);
	});

	it("types imported middleware required ctx from generated ctx keys", async () => {
		const cwd = middlewareProject({
			"src/middleware/context.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const withDb = createMiddleware({
\tprovides: {
\t\tdb: z.object({
\t\t\tquery: z.string(),
\t\t}),
\t},
});

export const withUser = createMiddleware({
\trequires: ["db"],
\tprovides: {
\t\tuser: z.object({
\t\t\tloaded: z.boolean(),
\t\t}),
\t},
\trun: async ({ ctx, next }) => {
\t\treturn next({
\t\t\tuser: {
\t\t\t\tloaded: ctx.db.query.length > 0,
\t\t\t},
\t\t});
\t},
});
`,
			"src/routes/middleware.ts": `export { withDb, withUser } from "../middleware/context.js";
`,
			"src/routes/users/route.ts": `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const route = createRouteRoot("/users");

export default route({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: ({ ctx }) => ({ type: "success", data: { ok: ctx.user.loaded } }),
\t}),
});
`,
		});

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(metadata).toContain('"file": "src/routes/middleware.ts"');
		expect(metadata).toContain('"db"');
		expect(metadata).toContain('"user"');
		expect(metadata).toContain("export type RoutaCtxByKey");
	});
});
