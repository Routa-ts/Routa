import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	devRuntimeExitMessage,
	relayRuntimeExit,
	runtimeArgs,
	runtimeEnv,
	sourceSnapshot,
	sourceSnapshotChanged,
	stubEmptyRouteFiles,
} from "./commands.js";
import { routesMetadataSource } from "./generate.js";
import { run, unsupportedRuntimeMessage } from "./index.js";
import { generateOpenApi } from "./openapi.js";
import { validateProject } from "./project.js";
import { createProjectApplication } from "./runtime.js";
import { shouldUseColor } from "./ui.js";

/** The header Routa documents on every response. */
const identity = {
	"x-request-id": {
		required: true,
		description: "The request identity Routa generated for this request.",
		schema: { type: "string", format: "uuid" },
	},
};

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

describe("routa cli", () => {
	afterEach(() => vi.unstubAllEnvs());
	it("passes explicit dev and start modes to the runtime", () => {
		expect(runtimeArgs("/runtime.js", "/app", "/app", true, "dev")).toEqual([
			"--import",
			"tsx",
			"/runtime.js",
			"/app",
			"/app",
			"dev",
		]);
		expect(runtimeArgs("/runtime.js", "/app", "/app/dist", false, "start")).toEqual([
			"/runtime.js",
			"/app",
			"/app/dist",
			"start",
		]);
	});

	it("says when the dev server exits on its own and that a change restarts it", () => {
		expect(devRuntimeExitMessage(1, null)).toBe(
			"The Routa dev server exited with code 1. Fix the cause above; Routa restarts it when a file changes.\n",
		);
		expect(devRuntimeExitMessage(0, null)).toBeUndefined();
		expect(devRuntimeExitMessage(null, "SIGTERM")).toBeUndefined();
	});

	it.each(["dev", "start"] as const)("tells the %s runtime its mode through ROUTA_MODE", (mode) => {
		vi.stubEnv("ROUTA_MODE", "stale");
		vi.stubEnv("PORT", "4000");

		expect(runtimeEnv(mode)).toMatchObject({ ROUTA_MODE: mode, PORT: "4000" });
	});

	it.each(["SIGTERM", "SIGINT"] as const)(
		"stops the start runtime when the CLI receives %s",
		async (signal) => {
			const runtime = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
			const cli = Object.assign(new EventEmitter(), { exit: vi.fn<(code: number) => void>() });
			relayRuntimeExit(runtime, cli);
			await once(runtime, "spawn");

			cli.emit(signal, signal);
			await once(runtime, "exit");

			expect(runtime.signalCode).toBe(signal);
			expect(cli.exit).toHaveBeenCalledWith(signal === "SIGTERM" ? 143 : 130);
			expect(cli.listenerCount(signal)).toBe(0);
		},
	);

	it("exits the start CLI with the runtime's exit code", async () => {
		const runtime = spawn(process.execPath, ["-e", "process.exit(3)"]);
		const cli = Object.assign(new EventEmitter(), { exit: vi.fn<(code: number) => void>() });
		relayRuntimeExit(runtime, cli);

		await once(runtime, "exit");

		expect(cli.exit).toHaveBeenCalledWith(3);
	});

	it("explains that the CLI needs Node when Bun runs it", () => {
		expect(unsupportedRuntimeMessage({ node: "24.11.0", bun: "1.4.5" })).toBe(
			"Routa's CLI runs on Node.js 24 or later, and Bun 1.4.5 is running it. Run it without bun --bun, for example bun run dev, so the routa script starts under Node.\n",
		);
		expect(unsupportedRuntimeMessage({ node: "24.11.0" })).toBeUndefined();
	});

	it("prints help by default", async () => {
		const result = await run([]);

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("routa create [dir]");
	});

	it("prints colored help only when color is enabled", async () => {
		expect((await run([])).stdout).not.toContain("\u001b[");
		expect((await run([], { color: true })).stdout).toContain("\u001b[");
	});

	it("honors explicit color environment overrides", () => {
		const originalEnv = { ...process.env };
		const stdoutIsTTY = process.stdout.isTTY;

		try {
			Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
			process.env.CI = "true";
			process.env.FORCE_COLOR = "1";
			delete process.env.NO_COLOR;

			expect(shouldUseColor()).toBe(true);

			Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
			process.env.FORCE_COLOR = "0";

			expect(shouldUseColor()).toBe(false);

			delete process.env.FORCE_COLOR;
			process.env.NO_COLOR = "";

			expect(shouldUseColor()).toBe(false);
		} finally {
			process.env = originalEnv;
			Object.defineProperty(process.stdout, "isTTY", {
				value: stdoutIsTTY,
				configurable: true,
			});
		}
	});

	it("requires an OpenAPI file for scaffold", async () => {
		const result = await run(["scaffold"]);

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Missing OpenAPI input file");
	});

	it("creates a starter project from the advertised CLI command", async () => {
		vi.stubEnv("npm_config_user_agent", "pnpm/11.9.0");
		const cwd = mkdtempSync(join(tmpdir(), "routa-cli-create-"));

		const result = await run(["create", "my-api", "--no-openapi", "--no-git", "--no-install"], {
			cwd,
		});

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Your Routa app is ready");
		expect(result.stdout).toContain("pnpm dev");
		expect(result.stdout).toContain("Let's configure your Routa API");
		expect(existsSync(join(cwd, "my-api/package.json"))).toBe(true);
		expect(existsSync(join(cwd, "my-api/src/routes/status/route.ts"))).toBe(true);
		expect(existsSync(join(cwd, "my-api/openapi.yaml"))).toBe(false);
	});

	it("accepts scaffold flags before the OpenAPI input file", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-flags-before-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);

		const result = await run(["scaffold", "--preview", "openapi.yaml"], { cwd });

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Previewed");
		expect(existsSync(join(cwd, "src/routes/users/route.ts"))).toBe(false);
	});

	it("stops check before TypeScript in a Plug'n'Play project", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-check-pnp-"));
		createTypeScriptProject(cwd);
		writeFileSync(join(cwd, ".pnp.cjs"), "");

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"ROUTA_PNP_UNSUPPORTED: .pnp.cjs: Routa does not support Plug'n'Play installs.",
		);
		expect(result.stderr).toContain("nodeLinker: node-modules");
		expect(result.stderr).not.toContain("TS2688");
		expect(result.stderr).not.toContain("TypeScript check failed.");
		expect(result.stdout).not.toContain("Running TypeScript check");
	});

	it("finds a workspace's Plug'n'Play file above the project for build", async () => {
		const root = mkdtempSync(join(tmpdir(), "routa-build-pnp-"));
		const cwd = join(root, "apps/api");
		mkdirSync(cwd, { recursive: true });
		createTypeScriptProject(cwd);
		// A Plug'n'Play workspace member has no node_modules of its own.
		rmSync(join(cwd, "node_modules"), { recursive: true });
		writeFileSync(join(root, ".pnp.cjs"), "");

		const result = await run(["build"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_PNP_UNSUPPORTED: ../../.pnp.cjs:");
		expect(existsSync(join(cwd, "dist"))).toBe(false);
	});

	it("checks a project with its own node_modules below an unrelated Plug'n'Play file", async () => {
		const root = mkdtempSync(join(tmpdir(), "routa-independent-under-pnp-"));
		const cwd = join(root, "api");
		mkdirSync(cwd, { recursive: true });
		createTypeScriptProject(cwd);
		writeFileSync(join(root, ".pnp.cjs"), "");

		const result = await run(["check"], { cwd });

		expect(result.stderr ?? "").not.toContain("ROUTA_PNP_UNSUPPORTED");
		expect(result.stdout).toContain("Running TypeScript check");
	});

	it.each([
		["dev", true],
		["start", false],
	] as const)(
		"prints unexpected request errors in %s when onRequestError is omitted: %s",
		async (mode, printed) => {
			const cwd = mkdtempSync(join(tmpdir(), "routa-dev-request-error-"));
			createTypeScriptProject(cwd);
			writeFileSync(
				join(cwd, "src/routa.ts"),
				`import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({ logger: false });\n`,
			);
			mkdirSync(join(cwd, "src/routes/boom"), { recursive: true });
			writeFileSync(
				join(cwd, "src/routes/boom/route.ts"),
				`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/boom")({
\tget: createRoute({
\t\tresponses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => {
\t\t\tthrow new Error("database unreachable");
\t\t},
\t}),
});
`,
			);
			expect((await run(["generate"], { cwd })).code).toBe(0);
			const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);

			try {
				const { application } = await createProjectApplication(cwd, cwd, mode);
				const response = await application.fetch(new Request("http://localhost/boom"));

				expect(response.status).toBe(500);
				if (printed) {
					expect(consoleError).toHaveBeenCalledWith(
						"GET /boom failed with 500 (unexpected_failure in handler). Routa dev prints this because src/routa.ts sets no onRequestError.",
						expect.objectContaining({ message: "database unreachable" }),
					);
				} else {
					expect(consoleError).not.toHaveBeenCalled();
				}
			} finally {
				consoleError.mockRestore();
			}
		},
	);

	it("generates route metadata after validating a route graph", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-check-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/(private)/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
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
		);
		writeFileSync(
			join(cwd, "src/routes/(private)/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const requireAuth = createMiddleware({
\trequires: ["db"],
\tprovides: {
\t\tuser: z.unknown(),
\t},
});
`,
		);
		writeFileSync(
			join(cwd, "src/routes/(private)/users/route.ts"),
			`import { createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/users")({});
`,
		);

		const result = await run(["generate"], { cwd });

		expect(result.code).toBe(0);
		expect(result.stdout).toContain(
			"Generated .routa/routes.gen.ts and .routa/testing.gen.ts for 1 route file(s).",
		);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"/users"');
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			"src/routes/(private)/middleware.ts",
		);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"provides"');
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"ctx"');
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"db"');
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"user"');
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			"export type UsersCtx",
		);
	}, 15_000);

	it("reports when check runs TypeScript no-emit", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-check-type-error-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRouteRoot } from "@routa-ts/core";

const userId: string = 1;

export default createRouteRoot("/users")({});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stdout).toContain("Routa validation passed for 1 route file(s).");
		expect(result.stdout).toContain("Running TypeScript check: tsc -p tsconfig.json --noEmit");
		expect(result.stderr).toContain("TypeScript check failed.");
	});

	it("typechecks middleware requires against provided ctx keys", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-middleware-requires-typecheck-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/middleware"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/middleware/permissions.ts"),
			`import { createMiddleware } from "@routa-ts/core";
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
		);
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stdout).toContain("Running TypeScript check: tsc -p tsconfig.json --noEmit");
		expect(result.stderr).toContain("TypeScript check failed.");
		expect(result.stdout).toContain("requiredUser");
	});

	it("reports middleware order diagnostics when requirements are missing", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-middleware-order-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/(private)/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/(private)/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const requireAuth = createMiddleware({
\trequires: ["db"],
\tprovides: {
\t\tuser: z.unknown(),
\t},
});
`,
		);
		writeFileSync(
			join(cwd, "src/routes/(private)/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";

const requirePermission = createMiddleware({
\trequires: ["user"],
});

export default createRouteRoot("/users")({
\tmiddleware: [requirePermission],
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_MIDDLEWARE_ORDER");
		expect(result.stderr).toContain("requires ctx.db");
	});

	it("treats the request identity and logger as provided to every middleware", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-middleware-identity-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";

export const audit = createMiddleware({
\trequires: ["requestId", "correlationId", "logger"],
});
`,
		);
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/status")({
\tget: createRoute({ responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) }),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.stderr ?? "").toBe("");
		expect(result.code).toBe(0);
	});

	it("reports middleware that cannot be statically resolved", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-middleware-unresolved-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_MIDDLEWARE_UNRESOLVED");
		expect(result.stderr).toContain("...commonMiddleware");
	});

	it("injects middleware rejection responses into route metadata", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-middleware-rejects-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const declared = await run(["check"], { cwd });

		expect(declared.code).toBe(0);
		const metadata = JSON.parse(
			readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8").match(
				/export const routaRoutes = ([\s\S]*?) as const;/,
			)?.[1] ?? "[]",
		);
		expect(metadata[0].responses.get).toEqual([200, 401]);
		expect(metadata[0].middleware[0].rejects).toEqual([
			{
				type: "unauthorized",
				status: 401,
				schema: "z.object({ message: z.string() })",
			},
		]);
	});

	it("applies route-file middleware before method middleware", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-method-middleware-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users/$id"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/$id/route.ts"),
			`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const loadUserResource = createMiddleware({
\tprovides: {
\t\tuserResource: z.unknown(),
\t},
});

const requirePermission = createMiddleware({
\trequires: ["userResource"],
\tprovides: {
\t\tpermission: z.unknown(),
\t},
});

export default createRouteRoot("/users/:id")({
\tmiddleware: [loadUserResource],
\tpatch: createRoute({
\t\tmiddleware: [requirePermission],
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
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(metadata.indexOf("loadUserResource")).toBeLessThan(
			metadata.indexOf("requirePermission"),
		);
		expect(metadata).toContain('"userResource"');
		expect(metadata).toContain('"permission"');
	});

	it("keeps route middleware before method middleware regardless of property order", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-method-middleware-order-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users/$id"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/$id/route.ts"),
			`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const loadUserResource = createMiddleware({
\tprovides: {
\t\tuserResource: z.unknown(),
\t},
});

const requirePermission = createMiddleware({
\trequires: ["userResource"],
\tprovides: {
\t\tpermission: z.unknown(),
\t},
});

export default createRouteRoot("/users/:id")({
\tpatch: createRoute({
\t\tmiddleware: [requirePermission],
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.unknown(),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: null }),
\t}),
\tmiddleware: [loadUserResource],
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(metadata.indexOf("loadUserResource")).toBeLessThan(
			metadata.indexOf("requirePermission"),
		);
	});

	it("keeps per-method middleware out of other method chains", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-method-specific-middleware-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const loadUserResource = createMiddleware({
\tprovides: {
\t\tuserResource: z.unknown(),
\t},
});

const requirePermission = createMiddleware({
\trequires: ["userResource"],
\tprovides: {
\t\tpermission: z.unknown(),
\t},
});

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.unknown(),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: null }),
\t}),
\tpatch: createRoute({
\t\tmiddleware: [loadUserResource, requirePermission],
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
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = JSON.parse(
			readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8").match(
				/export const routaRoutes = ([\s\S]*?) as const;/,
			)?.[1] ?? "[]",
		);
		expect(metadata[0].middleware).toEqual([]);
		expect(metadata[0].methodMiddleware.get).toEqual([]);
		expect(metadata[0].methodMiddleware.patch.map((item: { name: string }) => item.name)).toEqual([
			"loadUserResource",
			"requirePermission",
		]);
	});

	it("applies route-local middleware to all methods and method middleware only to that method", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-local-middleware-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/middleware"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/middleware/context.ts"),
			`import { createMiddleware } from "@routa-ts/core";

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
		);
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = JSON.parse(
			readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8").match(
				/export const routaRoutes = ([\s\S]*?) as const;/,
			)?.[1] ?? "[]",
		);
		expect(metadata[0].middleware.map((item: { name: string }) => item.name)).toEqual([
			"withRouteCtx",
		]);
		expect(metadata[0].methodMiddleware.get.map((item: { name: string }) => item.name)).toEqual([
			"withRouteCtx",
			"withGetCtx",
		]);
		expect(metadata[0].methodMiddleware.post.map((item: { name: string }) => item.name)).toEqual([
			"withRouteCtx",
		]);

		const routes = (await createProjectApplication(cwd, cwd, "dev")).routes;
		const getRoute = routes.find((route) => route.method === "get");
		const postRoute = routes.find((route) => route.method === "post");

		expect(getRoute?.contract.middleware).toHaveLength(2);
		expect(postRoute?.contract.middleware).toHaveLength(1);
	});

	it("loads filesystem middleware exported under an alias, locally or through a re-export", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-aliased-middleware-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/middleware"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/middleware/audit.ts"),
			`import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

const Problem = z.object({ message: z.string() });

const hidden = createMiddleware({
\trejects: { unaudited: { status: 409, schema: Problem } },
\trun: async ({ next }) => next({}),
});

export { hidden as audit };
`,
		);
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";

const local = createMiddleware({ run: async ({ next }) => next({}) });

export { local as extraGuard };
export { audit as auditTrail } from "../middleware/audit.js";
`,
		);
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.stderr ?? "").toBe("");
		expect(result.code).toBe(0);
		const metadata = JSON.parse(
			readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8").match(
				/export const routaRoutes = ([\s\S]*?) as const;/,
			)?.[1] ?? "[]",
		);
		expect(
			metadata[0].middleware.map((item: { file: string; name: string }) => [item.file, item.name]),
		).toEqual([
			["src/routes/middleware.ts", "extraGuard"],
			["src/routes/middleware.ts", "auditTrail"],
		]);
		expect(
			(generateOpenApi(cwd).paths as Record<string, Record<string, { responses: object }>>)[
				"/users"
			].get.responses,
		).toHaveProperty("409.content.application/json.schema.properties.message");

		const routes = (await createProjectApplication(cwd, cwd, "dev")).routes;

		expect(routes[0]?.contract.middleware).toHaveLength(2);
	});

	it("prints a JSON route reference from resolved route metadata", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-routes-json-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/(private)/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/(private)/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const withSession = createMiddleware({
\tprovides: {
\t\tsession: z.object({ authenticated: z.boolean() }),
\t},
});
`,
		);
		writeFileSync(
			join(cwd, "src/routes/(private)/users/route.ts"),
			`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const requireAuth = createMiddleware({
\trequires: ["session"],
\tprovides: {
\t\tauth: z.object({ userId: z.string() }),
\t},
\trejects: {
\t\tunauthorized: {
\t\t\tstatus: 401,
\t\t\tschema: z.object({ message: z.string() }),
\t\t},
\t},
});

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tmiddleware: [requireAuth],
\t\tinput: {
\t\t\tquery: z.object({ limit: z.coerce.number().optional() }),
\t\t},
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
		);

		const result = await run(["routes", "--format", "json"], { cwd });

		expect(result.code).toBe(0);
		const reference = JSON.parse(result.stdout ?? "{}");
		expect(reference.routes).toHaveLength(1);
		expect(reference.routes[0].path).toBe("/users");
		expect(reference.routes[0].groups).toEqual(["(private)"]);
		expect(reference.routes[0].methods[0]).toMatchObject({
			method: "GET",
			inputs: { query: true },
			responses: [200, 401],
			ctx: ["auth", "session"],
			rejects: [
				{
					type: "unauthorized",
					status: 401,
					schema: "z.object({ message: z.string() })",
				},
			],
		});
		expect(
			reference.routes[0].methods[0].middleware.map((item: { name: string }) => item.name),
		).toEqual(["withSession", "requireAuth"]);
	});

	it("orders generated metadata by code units, not by the host locale", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-code-unit-order-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const withNames = createMiddleware({
\tprovides: { alpha: z.string(), Zeta: z.string() },
\trejects: {
\t\talpha: { status: 403, schema: z.object({ message: z.string() }) },
\t\tZeta: { status: 401, schema: z.object({ message: z.string() }) },
\t},
});
`,
		);

		for (const name of ["alpha", "Zeta"]) {
			mkdirSync(join(cwd, "src/routes", name), { recursive: true });
			writeFileSync(
				join(cwd, "src/routes", name, "route.ts"),
				`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/${name}")({
\tget: createRoute({
\t\tresponses: { success: { status: 200, schema: z.unknown() } },
\t\trun: () => ({ type: "success", data: null }),
\t}),
});
`,
			);
		}

		expect((await run(["generate"], { cwd })).code).toBe(0);
		const reference = JSON.parse(
			(await run(["routes", "--format", "json"], { cwd })).stdout ?? "{}",
		);
		const metadata = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");

		const routes = validateProject(cwd).routes;
		const originalOrder = routes.map((route) => route.file);
		expect(routesMetadataSource(routes)).toBe(routesMetadataSource([...routes].reverse()));
		expect(routes.map((route) => route.file)).toEqual(originalOrder);
		const samePath = routes.map((route) => ({ ...route, path: "/same" }));
		expect(routesMetadataSource(samePath)).toBe(routesMetadataSource([...samePath].reverse()));
		expect(metadata.indexOf('"path": "/Zeta"')).toBeLessThan(metadata.indexOf('"path": "/alpha"'));

		// Every locale's collation puts "alpha" first; code units put "Z" (U+005A) before "a".
		expect(reference.routes.map((route: { path: string }) => route.path)).toEqual([
			"/Zeta",
			"/alpha",
		]);
		expect(reference.routes[0].methods[0].ctx).toEqual(["Zeta", "alpha"]);
		expect(
			reference.routes[0].methods[0].rejects.map((reject: { type: string }) => reject.type),
		).toEqual(["Zeta", "alpha"]);
		const ctxTypes = metadata
			.split(/^export type /m)
			.slice(1)
			.filter((type) => type.includes('"alpha": '));
		expect(ctxTypes.map((type) => type.slice(0, type.indexOf(" ")))).toEqual([
			"ZetaCtx",
			"AlphaCtx",
			"RoutaRouteCtxByPath",
			"RoutaCtxByKey",
		]);
		for (const type of ctxTypes) {
			expect(type.indexOf('"Zeta": ')).toBeGreaterThan(-1);
			expect(type.indexOf('"Zeta": ')).toBeLessThan(type.indexOf('"alpha": '));
		}
	}, 15_000);

	it("prints a Markdown route reference by default", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-routes-markdown-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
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
		);

		const result = await run(["routes"], { cwd });

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("# Routa Route Reference");
		expect(result.stdout).toContain("## /status");
		expect(result.stdout).toContain("### GET");
		expect(result.stdout).toContain("Middleware:");
	});

	it("rejects invalid route reference formats", async () => {
		const result = await run(["routes", "--format", "yaml"], { cwd: repoRoot });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Invalid routes format");
	});

	it("rejects malformed generated middleware exports at runtime", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-malformed-middleware-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, ".routa"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`export const withTenant = {};
`,
		);
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";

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
		);
		writeFileSync(
			join(cwd, ".routa/routes.gen.ts"),
			`export const routaRoutes = [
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
		);

		await expect(createProjectApplication(cwd, cwd, "dev")).rejects.toThrow(
			"Middleware withTenant was not exported by src/routes/middleware.ts.",
		);
	});

	it("parses middleware contracts with nested input schemas", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-middleware-input-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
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
		);
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createMiddleware, createRouteRoot } from "@routa-ts/core";

const requireTenant = createMiddleware({
\trequires: ["tenant"],
});

export default createRouteRoot("/users")({
\tmiddleware: [requireTenant],
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"tenant"');
	});

	it("types handler ctx through createRouteRoot path lookup", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-root-ctx-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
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
		);
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'declare module "@routa-ts/core"',
		);
	});

	it("types imported middleware required ctx from generated ctx keys", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-imported-middleware-ctx-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/middleware"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/middleware/context.ts"),
			`import { createMiddleware } from "@routa-ts/core";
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
		);
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`export { withDb, withUser } from "../middleware/context.js";
`,
		);
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(metadata).toContain('"file": "src/routes/middleware.ts"');
		expect(metadata).toContain('"db"');
		expect(metadata).toContain('"user"');
		expect(metadata).toContain("export type RoutaCtxByKey");
	});

	it("parses direct route contracts with nested input schemas through TypeScript AST", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-ast-input-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/search"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/search/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/search")({
\tget: createRoute({
\t\tinput: {
\t\t\tquery: z.object({
\t\t\t\tfilters: z.object({
\t\t\t\t\tstatus: z.string(),
\t\t\t\t}),
\t\t\t}),
\t\t},
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({
\t\t\t\t\tbody: z.string(),
\t\t\t\t}),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: { body: "" } }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(metadata).toContain('"query": true');
		expect(metadata).toContain('"body": false');
		expect(metadata).toContain('"responses": {');
		expect(metadata).toContain('"get": [');
		expect(metadata).toContain("200");
	});

	it("reports duplicate route paths before typechecking", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-duplicate-routes-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/(admin)/users"), { recursive: true });
		const routeSource = `import { createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/users")({});
`;
		writeFileSync(join(cwd, "src/routes/users/route.ts"), routeSource);
		writeFileSync(join(cwd, "src/routes/(admin)/users/route.ts"), routeSource);

		const result = await run(["build"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_DUPLICATE_ROUTE");
		expect(result.stderr).toContain("/users");
	});

	it("uses the internal package runtime for dev and start", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-server-entry-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const dev = await run(["dev", "--print"], { cwd });
		writeCompiledRuntimeFiles(cwd, [
			"src/routa.ts",
			".routa/routes.gen.ts",
			"src/routes/status/route.ts",
		]);
		const start = await run(["start", "--print"], { cwd });

		expect(dev.code).toBe(0);
		expect(start.code).toBe(0);
		expect(dev.stdout).toContain("runtime.js");
		expect(start.stdout).toContain("runtime.js");
		expect(existsSync(join(cwd, ".routa/server.ts"))).toBe(false);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"/status"');
	});

	it("fails production start preparation when dist output is missing", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-start-missing-dist-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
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
		);

		const start = await run(["start", "--print"], { cwd });

		expect(start.code).toBe(1);
		expect(start.stderr).toContain("Run routa build first.");
	});

	it("fails production start preparation when generated schema output is missing", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-start-missing-schema-dist-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/schemas.ts"),
			`import { z } from "zod";

export const GetStatusResponse = z.object({ ok: z.boolean() });
`,
		);
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { GetStatusResponse } from "./schemas.js";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: GetStatusResponse,
\t\t\t},
\t\t},
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);

		const dev = await run(["dev", "--print"], { cwd });
		writeCompiledRuntimeFiles(cwd, [
			"src/routa.ts",
			".routa/routes.gen.ts",
			"src/routes/status/route.ts",
		]);
		const start = await run(["start", "--print"], { cwd });

		expect(dev.code).toBe(0);
		expect(start.code).toBe(1);
		expect(start.stderr).toContain(
			"Missing compiled runtime output for src/routes/status/schemas.ts.",
		);
	});

	it("stubs empty route files without overwriting user code", () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-stub-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/(private)/users/$userId"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(join(cwd, "src/routes/(private)/users/$userId/route.ts"), "");
		writeFileSync(join(cwd, "src/routes/tasks.$taskId.ts"), "");
		writeFileSync(join(cwd, "src/routes/users/route.ts"), "");
		writeFileSync(join(cwd, "src/routes/status/route.ts"), "export default {};\n");

		const written = stubEmptyRouteFiles(cwd);

		expect(written).toHaveLength(3);
		expect(written).toEqual(
			expect.arrayContaining([
				"src/routes/(private)/users/$userId/route.ts",
				"src/routes/tasks.$taskId.ts",
				"src/routes/users/route.ts",
			]),
		);
		expect(readFileSync(join(cwd, "src/routes/users/route.ts"), "utf8")).toContain(
			'import { createRoute, createRouteRoot } from "@routa-ts/core";',
		);
		expect(readFileSync(join(cwd, "src/routes/users/route.ts"), "utf8")).toContain(
			'const route = createRouteRoot("/users");',
		);
		expect(
			readFileSync(join(cwd, "src/routes/(private)/users/$userId/route.ts"), "utf8"),
		).toContain('const route = createRouteRoot("/users/:userId");');
		expect(readFileSync(join(cwd, "src/routes/tasks.$taskId.ts"), "utf8")).toContain(
			'const route = createRouteRoot("/tasks/:taskId");',
		);
		expect(readFileSync(join(cwd, "src/routes/users/route.ts"), "utf8")).toContain("responses: {}");
		expect(readFileSync(join(cwd, "src/routes/status/route.ts"), "utf8")).toBe(
			"export default {};\n",
		);
	});

	it("detects source file changes for dev restarts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-source-snapshot-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(join(cwd, "src/routes/status/route.ts"), "export default {};\n");

		const before = sourceSnapshot(cwd);
		await waitForMtimeTick();
		writeFileSync(join(cwd, "src/routes/status/route.ts"), "export default { get: {} };\n");
		const after = sourceSnapshot(cwd);

		expect(sourceSnapshotChanged(before, after)).toBe(true);
		expect(sourceSnapshotChanged(after, after)).toBe(false);
	});

	it("points a workspace root at the Routa project below it", async () => {
		const root = mkdtempSync(join(tmpdir(), "routa-workspace-root-"));
		writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["services/*"] }));
		mkdirSync(join(root, "services/api/src"), { recursive: true });
		writeFileSync(join(root, "services/api/src/routa.ts"), "");

		const result = await run(["check"], { cwd: root });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"Suggestion: Run this command in the Routa project at services/api, or through your package manager's workspace filter.",
		);
	});

	it("suggests pnpm's create command when no package manager ran Routa", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-no-project-default-"));
		vi.stubEnv("npm_config_user_agent", "");

		const result = await run(["check"], { cwd });

		expect(result.stderr).toContain(
			"Suggestion: Create a project with pnpm create routa-ts@latest, or run this command at the project root.",
		);
	});

	it("suggests the detected package manager's create command", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-no-project-"));
		vi.stubEnv("npm_config_user_agent", "npm/11.6.0 node/v24.11.0 darwin arm64");

		const result = await run(["check"], { cwd });

		expect(result.stderr).toContain(
			"Suggestion: Create a project with npm create routa-ts@latest, or run this command at the project root.",
		);
	});

	it("reports missing success responses before typechecking", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-missing-success-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: {},
\t\trun: async () => ({ type: "success", data: null }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_MISSING_SUCCESS_RESPONSE");
		expect(result.stderr).toContain("GET /users");
	});

	it.each([
		[302, true],
		[308, true],
		[304, false],
		[300, false],
	])("accepts a %s-only route as successful: %s", async (status, accepted) => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-redirect-only-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/$slug"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/$slug/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/:slug")({
\tget: createRoute({
\t\tinput: { params: z.object({ slug: z.string() }) },
\t\tresponses: {
\t\t\tredirect: { status: ${status}, headers: z.object({ location: z.url() }) },
\t\t\tnotFound: { status: 404, schema: z.object({ message: z.string() }) },
\t\t},
\t\trun: ({ response }) => response.notFound({ message: "Link not found." }),
\t}),
});
`,
		);

		const result = await run(["generate"], { cwd });

		if (accepted) {
			expect(result.code).toBe(0);
		} else {
			expect(result.stderr).toContain(
				`ROUTA_MISSING_SUCCESS_RESPONSE: src/routes/$slug/route.ts: GET /:slug is missing a 2xx success or redirect response.`,
			);
		}
	});

	it("reads statuses from outcomes, not from values nested inside them", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-nested-status-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/items"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/items/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/items")({
\tget: createRoute({
\t\tresponses: {
\t\t\tnotFound: {
\t\t\t\tstatus: 404,
\t\t\t\tschema: z.object({ status: z.number() }).meta({ example: { status: 302 } }),
\t\t\t},
\t\t},
\t\trun: ({ response }) => response.notFound({ status: 404 }),
\t}),
});
`,
		);

		const result = await run(["generate"], { cwd });

		expect(result.stderr).toContain(
			"ROUTA_MISSING_SUCCESS_RESPONSE: src/routes/items/route.ts: GET /items is missing a 2xx success or redirect response.",
		);
	});

	it("requires DELETE routes to declare a 2xx success response", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-missing-delete-success-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/users")({
\tdelete: createRoute({
\t\tresponses: {},
\t\trun: async () => ({ type: "success", data: null }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_MISSING_SUCCESS_RESPONSE");
		expect(result.stderr).toContain("DELETE /users");
	});

	it("accepts DELETE routes that declare a 204 success response", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-delete-204-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/users")({
\tdelete: createRoute({
\t\tresponses: {
\t\t\tsuccess: { status: 204 },
\t\t},
\t\trun: () => ({ type: "success" }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'"delete": [\n\t\t\t\t204',
		);
	});

	it("records headers and cookies in generated route metadata", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-input-headers-cookies-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tinput: {
\t\t\theaders: z.object({ authorization: z.string() }),
\t\t\tcookies: z.object({ session: z.string() }),
\t\t},
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		const metadata = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(metadata).toContain('"headers": true');
		expect(metadata).toContain('"cookies": true');
	});

	it("can validate without writing routes.gen.ts", () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-validate-no-write-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);

		const validation = validateProject(cwd, { write: false });

		expect(validation.diagnostics).toEqual([]);
		expect(existsSync(join(cwd, ".routa/routes.gen.ts"))).toBe(false);
	});

	it("generates OpenAPI without writing routes.gen.ts", () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-no-write-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);

		const openapi = generateOpenApi(cwd);

		expect(openapi.paths?.["/status"]?.get).toBeDefined();
		expect(existsSync(join(cwd, ".routa/routes.gen.ts"))).toBe(false);
	});

	it("skips symlink cycles while snapshotting source files", () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-symlink-cycle-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);
		symlinkSync(join(cwd, "src"), join(cwd, "src/loop"), "dir");

		const snapshot = sourceSnapshot(cwd);

		expect(snapshot.has("src/routes/status/route.ts")).toBe(true);
		expect(snapshot.has("src/routa.ts")).toBe(true);
		expect([...snapshot.keys()].some((file) => file.includes(`${sep}loop${sep}`))).toBe(false);
	});

	it("resolves export default identifiers to route configs", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-config-ident-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const route = createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: { ok: true } }),
\t}),
});

export default route;
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"/status"');
	});

	it("keeps the methods of a route file that imports createRoute under another name", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-alias-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute as defineRoute, createRouteRoot } from "@routa-ts/core";
import * as core from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: defineRoute({
\t\tresponses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
\tpost: core.createRoute({
\t\tresponses: { created: { status: 201, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => ({ type: "created", data: { ok: true } }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code, result.stderr).toBe(0);
		const routes = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(routes).toMatch(/"methods": \[\s*"GET",\s*"POST"\s*\]/);
		const openapi = generateOpenApi(cwd) as {
			paths: Record<string, Record<string, { responses: Record<string, unknown> }>>;
		};
		expect(Object.keys(openapi.paths["/status"] ?? {}).sort()).toEqual(["get", "post"]);
		expect(Object.keys(openapi.paths["/status"]?.get?.responses ?? {})).toContain("200");
	});

	it("reports a route method whose contract Routa cannot read", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-method-unresolved-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(join(cwd, "src/routing.ts"), `export { createRoute } from "@routa-ts/core";\n`);
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { createRoute } from "../../routing.js";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_ROUTE_METHOD_UNRESOLVED");
		expect(result.stderr).toContain("GET /status");
	});

	it("reports unresolved route configs", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-route-config-unresolved-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`const route = missingFactory();
export default route;
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_ROUTE_CONFIG_UNRESOLVED");
	});

	it("rejects legacy route config helpers", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-legacy-route-config-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`const legacyRoute = (config: unknown) => config;

export default legacyRoute({});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_ROUTE_CONFIG_UNRESOLVED");
		expect(result.stderr).toContain('createRouteRoot("/status")');
	});

	it("rejects explicit OPTIONS route contracts", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-explicit-options-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
	options: createRoute({
		responses: { success: { status: 204, schema: z.null() } },
		run: () => ({ type: "success", data: null }),
	}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPTIONS_AUTOMATIC");
		expect(result.stderr).toContain("Remove the options contract");
	});

	it("reports duplicate schema exports with Routa diagnostics", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-duplicate-schema-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/users")({});
`,
		);
		writeFileSync(
			join(cwd, "src/routes/users/schemas.ts"),
			`export const UserResponse = {};
export const UserResponse = {};
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_DUPLICATE_SCHEMA_NAME");
		expect(result.stderr).toContain("UserResponse");
	});

	it("scaffolds collection routes from OpenAPI YAML", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-yaml-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                type: array
                items:
                  type: object
                  required:
                    - id
                  properties:
                    id:
                      type: string
    post:
      operationId: createUser
      requestBody:
        content:
          application/json:
            schema:
              type: object
              required:
                - name
              properties:
                name:
                  type: string
      responses:
        "201":
          description: Created user
          content:
            application/json:
              schema:
                type: object
                required:
                  - id
                properties:
                  id:
                    type: string
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, "src/routes/users/route.ts"), "utf8")).toContain(
			"get: createRoute",
		);
		expect(readFileSync(join(cwd, "src/routes/users/route.ts"), "utf8")).toContain(
			"post: createRoute",
		);
		expect(readFileSync(join(cwd, "src/routes/users/route.ts"), "utf8")).toContain(
			'data: { id: "" }',
		);
		expect(readFileSync(join(cwd, "src/routes/users/schemas.ts"), "utf8")).toContain(
			"export const CreateUserBody",
		);
		expect(readFileSync(join(cwd, ".routa/manifest.json"), "utf8")).toContain("listUsers");
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"/users"');
	});

	it("scaffolds item params from OpenAPI JSON", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-json-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.json"),
			JSON.stringify({
				openapi: "3.1.0",
				info: { title: "Users API", version: "0.0.0" },
				paths: {
					"/users/{id}": {
						get: {
							operationId: "getUserById",
							parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
							responses: {
								"200": {
									description: "User",
									content: { "application/json": { schema: { type: "object" } } },
								},
							},
						},
					},
				},
			}),
		);

		const result = await run(["scaffold", "openapi.json"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, "src/routes/users/$id/route.ts"), "utf8")).toContain(
			"params: GetUserByIdParams",
		);
		expect(readFileSync(join(cwd, "src/routes/users/$id/schemas.ts"), "utf8")).toContain(
			"id: z.string()",
		);
	});

	it("accepts absolute OpenAPI input paths", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-absolute-"));
		createTypeScriptProject(cwd);
		const input = join(cwd, "openapi.yaml");
		writeFileSync(
			input,
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /status:
    get:
      operationId: getStatus
      responses:
        "200":
          description: Status
`,
		);

		const result = await run(["scaffold", input], { cwd });

		expect(result.code).toBe(0);
		expect(existsSync(join(cwd, "src/routes/status/route.ts"))).toBe(true);
	});

	it("scaffolds path-item parameters into operation input", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-path-item-params-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users/{id}:
    parameters:
      - name: id
        in: path
        required: true
        schema:
          type: string
    get:
      operationId: getUser
      responses:
        "200":
          description: User
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });
		const route = readFileSync(join(cwd, "src/routes/users/$id/route.ts"), "utf8");
		const schemas = readFileSync(join(cwd, "src/routes/users/$id/schemas.ts"), "utf8");

		expect(result.code).toBe(0);
		expect(route).toContain("params: GetUserParams");
		expect(schemas).toContain("export const GetUserParams = z.object({");
		expect(schemas).toContain("id: z.string()");
	});

	it("explains malformed OpenAPI parameters without throwing raw type errors", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-bad-params-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users/{id}:
    parameters:
      id:
        in: path
    get:
      operationId: getUser
      responses:
        "200":
          description: User
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_INVALID_PARAMETERS");
		expect(result.stderr).toContain("Path-level parameters for /users/{id} must be an array.");
	});

	it("preserves multiple successful scaffold responses", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-multi-success-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /reports:
    post:
      operationId: createReport
      responses:
        "201":
          description: Created report
          content:
            application/json:
              schema:
                type: object
                required:
                  - id
                properties:
                  id:
                    type: string
        "202":
          description: Accepted report
          content:
            application/json:
              schema:
                type: object
                required:
                  - queued
                properties:
                  queued:
                    type: boolean
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });
		const route = readFileSync(join(cwd, "src/routes/reports/route.ts"), "utf8");
		const schemas = readFileSync(join(cwd, "src/routes/reports/schemas.ts"), "utf8");

		expect(result.code).toBe(0);
		expect(route).toContain("success: {");
		expect(route).toContain("status: 201");
		expect(route).toContain("success202: {");
		expect(route).toContain("status: 202");
		expect(route).toContain("schema: CreateReportResponse201");
		expect(route).toContain("schema: CreateReportResponse202");
		expect(schemas).toContain("export const CreateReportResponse201 = z.object({");
		expect(schemas).toContain("export const CreateReportResponse202 = z.object({");
	});

	it("preserves component ref schema identity", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-component-ref-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users/{id}:
    get:
      operationId: getUser
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: User
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/User"
components:
  schemas:
    User:
      type: object
      required:
        - id
      properties:
        id:
          type: string
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(0);
		const schemas = readFileSync(join(cwd, "src/routes/users/$id/schemas.ts"), "utf8");
		expect(schemas).toContain("export const User = z.object");
		expect(schemas).toContain("export const GetUserResponse = User");
	});

	it("rejects unsupported scaffold input before writing files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-txt-"));
		createTypeScriptProject(cwd);
		writeFileSync(join(cwd, "openapi.txt"), "not supported");

		const result = await run(["scaffold", "openapi.txt"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Unsupported OpenAPI input");
	});

	it("reports missing OpenAPI input files with next steps", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-missing-file-"));
		createTypeScriptProject(cwd);

		const result = await run(["scaffold", "missing.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_FILE_NOT_FOUND");
		expect(result.stderr).toContain("Could not find missing.yaml");
		expect(result.stderr).toContain("Run this command from the project root");
	});

	it("accepts .yml OpenAPI input files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-yml-"));
		createTypeScriptProject(cwd);
		writeFileSync(join(cwd, "openapi.yml"), simpleUsersOpenApi());

		const result = await run(["scaffold", "openapi.yml"], { cwd });

		expect(result.code).toBe(0);
		expect(existsSync(join(cwd, "src/routes/users/route.ts"))).toBe(true);
	});

	it("explains when an OpenAPI paths fragment is missing the root paths object", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-fragment-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'ROUTA_OPENAPI_MISSING_PATHS: openapi.yaml is missing the required top-level "paths" object.',
		);
		expect(result.stderr).toContain('Found path-like root key "/users".');
		expect(result.stderr).toContain(
			"Those route definitions need to be nested under top-level paths:",
		);
		expect(result.stderr).toContain("paths:");
		expect(result.stderr).toContain("  /users:");
		expect(existsSync(join(cwd, "src/routes/users/route.ts"))).toBe(false);
	});

	it("reports OpenAPI YAML parser errors with file context", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-yaml-error-"));
		createTypeScriptProject(cwd);
		writeFileSync(join(cwd, "openapi.yaml"), "openapi: [\n");

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			"ROUTA_OPENAPI_PARSE_ERROR: openapi.yaml could not be parsed as YAML.",
		);
		expect(result.stderr).toContain("Parser error:");
	});

	it("explains when paths is not an object", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-invalid-paths-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths: []
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_INVALID_PATHS");
		expect(result.stderr).toContain('"paths" must be an object');
	});

	it("explains missing OpenAPI version and info metadata", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-root-metadata-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
`,
		);

		const missingVersion = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(missingVersion.code).toBe(1);
		expect(missingVersion.stderr).toContain("ROUTA_OPENAPI_MISSING_OPENAPI_VERSION");

		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
paths:
  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
`,
		);

		const missingInfo = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(missingInfo.code).toBe(1);
		expect(missingInfo.stderr).toContain("ROUTA_OPENAPI_MISSING_INFO");
		expect(missingInfo.stderr).toContain("info:");
	});

	it("explains invalid path keys and unsupported methods", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-path-method-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
`,
		);

		const invalidPath = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(invalidPath.code).toBe(1);
		expect(invalidPath.stderr).toContain("ROUTA_OPENAPI_INVALID_PATH_KEY");
		expect(invalidPath.stderr).toContain('Use "/users" instead of "users"');

		writeOpenApiPaths(
			cwd,
			`  /users:
    GET:
      operationId: listUsers
      responses:
        "200":
          description: Users
`,
		);

		const uppercaseMethod = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(uppercaseMethod.code).toBe(1);
		expect(uppercaseMethod.stderr).toContain("ROUTA_OPENAPI_UNSUPPORTED_METHOD");
		expect(uppercaseMethod.stderr).toContain('Use lowercase "get" instead of "GET"');

		writeOpenApiPaths(
			cwd,
			`  /users:
    gets:
      operationId: listUsers
      responses:
        "200":
          description: Users
`,
		);

		const typoMethod = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(typoMethod.code).toBe(1);
		expect(typoMethod.stderr).toContain("Allowed methods: get, post, put");
	});

	it("scaffolds coercing parameter schemas and lowercases header names", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-param-coercion-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /items:
    get:
      operationId: listItems
      parameters:
        - name: limit
          in: query
          required: false
          schema:
            type: integer
        - name: archived
          in: query
          required: false
          schema:
            type: boolean
        - name: X-Request-Id
          in: header
          required: true
          schema:
            type: string
      responses:
        "200":
          description: Items
          content:
            application/json:
              schema:
                type: object
                required:
                  - ok
                properties:
                  ok:
                    type: boolean
`,
		);

		const scaffold = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(scaffold.code).toBe(0);

		const schemas = readFileSync(join(cwd, "src/routes/items/schemas.ts"), "utf8");
		expect(schemas).toContain("limit: z.coerce.number().int().optional()");
		expect(schemas).toContain("archived: z.stringbool().optional()");
		expect(schemas).toContain('"x-request-id": z.string()');

		const drift = await run(["openapi", "check"], { cwd });
		expect(drift.code).toBe(0);
		expect(drift.stdout).toContain("No drift detected");
	});

	it("creates the first OpenAPI baseline with --update-baseline", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-first-baseline-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => ({ type: "success", data: { ok: true } }),
\t}),
});
`,
		);

		const missing = await run(["openapi", "check"], { cwd });
		expect(missing.code).toBe(1);
		expect(missing.stderr).toBe(
			"Missing .routa/openapi-baseline.json. Run routa openapi breaking --update-baseline to accept the current contract as the first baseline.\n",
		);

		const created = await run(["openapi", "breaking", "--update-baseline"], { cwd });
		expect(created).toEqual({ code: 0, stdout: "OpenAPI baseline created.\n" });

		const check = await run(["openapi", "check"], { cwd });
		expect(check.code).toBe(0);
		expect(check.stdout).toContain("No drift detected");

		const updated = await run(["openapi", "breaking", "--update-baseline"], { cwd });
		expect(updated).toEqual({ code: 0, stdout: "OpenAPI baseline updated.\n" });
	});

	it("keeps one x-request-id when the source documents it in another case", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-identity-case-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /status:
    get:
      operationId: getStatus
      responses:
        "204":
          description: Up
          headers:
            X-Request-ID:
              schema:
                type: string
`,
		);

		const scaffold = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(scaffold.code).toBe(0);

		const baseline = readFileSync(join(cwd, ".routa/openapi-baseline.json"), "utf8");
		expect(baseline).not.toContain("X-Request-ID");

		const drift = await run(["openapi", "check"], { cwd });
		expect(drift.code).toBe(0);
		expect(drift.stdout).toContain("No drift detected");
	});

	it("documents the project's correlation header in the scaffold baseline", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-identity-correlation-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routa.ts"),
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({ correlation: true });\n',
		);
		writeOpenApiPaths(
			cwd,
			`  /status:
    get:
      operationId: getStatus
      responses:
        "204":
          description: Up
`,
		);

		const scaffold = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(scaffold.code).toBe(0);

		const baseline = readFileSync(join(cwd, ".routa/openapi-baseline.json"), "utf8");
		expect(baseline).toContain('"x-correlation-id"');
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'routaCorrelationHeader = "x-correlation-id"',
		);

		const drift = await run(["openapi", "check"], { cwd });
		expect(drift.code).toBe(0);
		expect(drift.stdout).toContain("No drift detected");
	});

	it("stops scaffold before writing files when the correlation header is a credential header", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-correlation-conflict-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routa.ts"),
			`import { apiKey, createRouta } from "@routa-ts/core";
import { z } from "zod";

export default createRouta({
	correlation: { header: "x-api-key" },
	authentication: {
		principal: z.object({ id: z.string() }),
		schemes: {
			serviceKey: apiKey({ header: "X-Api-Key", authenticate: () => ({ type: "rejected" }) }),
		},
	},
});
`,
		);
		writeOpenApiPaths(
			cwd,
			`  /status:
    get:
      operationId: getStatus
      responses:
        "204":
          description: Up
`,
		);

		const scaffold = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(scaffold.code).toBe(1);
		expect(scaffold.stderr).toContain("ROUTA_CORRELATION_HEADER_CONFLICT: src/routa.ts:");
		expect(scaffold.stderr).toContain('the apiKey scheme "serviceKey"');
		expect(existsSync(join(cwd, ".routa"))).toBe(false);
	});

	it("rejects structured parameter schemas that cannot arrive as strings", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-param-structured-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /items:
    get:
      operationId: listItems
      parameters:
        - name: tags
          in: query
          required: false
          schema:
            type: array
            items:
              type: string
      responses:
        "200":
          description: Items
          content:
            application/json:
              schema:
                type: object
                properties:
                  ok:
                    type: boolean
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_UNSUPPORTED_PARAMETER_SCHEMA");
		expect(result.stderr).toContain("tags");
	});

	it("scaffolds route metadata that routa check reproduces byte-for-byte", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-metadata-stable-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });

		const scaffolded = readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
		expect(scaffolded).toContain('"methodMiddleware"');
		expect(scaffolded).toContain('"responses"');

		const validation = validateProject(cwd);

		expect(validation.diagnostics).toEqual([]);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toBe(scaffolded);
	});

	it("creates starter metadata that routa check reproduces byte-for-byte", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-create-metadata-stable-"));

		const result = await run(["create", "my-api", "--no-git", "--no-install"], { cwd });
		expect(result.code).toBe(0);

		const projectDir = join(cwd, "my-api");
		const created = readFileSync(join(projectDir, ".routa/routes.gen.ts"), "utf8");
		const validation = validateProject(projectDir);

		expect(validation.diagnostics).toEqual([]);
		expect(readFileSync(join(projectDir, ".routa/routes.gen.ts"), "utf8")).toBe(created);
	});

	it("round-trips widened schema shapes through scaffold and drift check", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-widened-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /widgets:
    get:
      operationId: listWidgets
      responses:
        "200":
          description: Widgets
          content:
            application/json:
              schema:
                type: object
                required:
                  - status
                  - labels
                  - contact
                  - entityId
                  - delivery
                  - createdAt
                properties:
                  status:
                    const: active
                  labels:
                    type: object
                    additionalProperties:
                      type: string
                  contact:
                    type: string
                    format: email
                  entityId:
                    type: string
                    format: uuid
                  delivery:
                    anyOf:
                      - type: object
                        required:
                          - kind
                          - email
                        properties:
                          kind:
                            const: email
                          email:
                            type: string
                            format: email
                      - type: object
                        required:
                          - kind
                          - callback
                        properties:
                          kind:
                            const: webhook
                          callback:
                            type: string
                            format: uri
                  nickname:
                    type:
                      - string
                      - "null"
                  size:
                    anyOf:
                      - type: string
                      - type: integer
                  createdAt:
                    type: string
                    format: date-time
`,
		);

		const scaffold = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(scaffold.code).toBe(0);

		const schemas = readFileSync(join(cwd, "src/routes/widgets/schemas.ts"), "utf8");
		expect(schemas).toContain('status: z.literal("active")');
		expect(schemas).toContain("labels: z.record(z.string(), z.string())");
		expect(schemas).toContain("contact: z.email()");
		expect(schemas).toContain("entityId: z.uuid()");
		expect(schemas).toContain('z.union([z.object({\n\tkind: z.literal("email")');
		expect(schemas).toContain('kind: z.literal("webhook")');
		expect(schemas).toContain("callback: z.url()");
		expect(schemas).toContain("nickname: z.string().nullable().optional()");
		expect(schemas).toContain("size: z.union([z.string(), z.int()]).optional()");
		expect(schemas).toContain("createdAt: z.iso.datetime()");
		const route = readFileSync(join(cwd, "src/routes/widgets/route.ts"), "utf8");
		expect(route).toContain('contact: "example@example.com"');
		expect(route).toContain('entityId: "00000000-0000-4000-8000-000000000000"');
		expect(route).toContain('createdAt: "2026-01-01T00:00:00.000Z"');

		const drift = await run(["openapi", "check"], { cwd });
		expect(drift.code).toBe(0);
		expect(drift.stdout).toContain("No drift detected");
	});

	it("round-trips discriminated oneOf unions through scaffold and drift check", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-one-of-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Pets
  version: 1.0.0
paths:
  /pets:
    get:
      operationId: listPets
      responses:
        "200":
          description: Pet
          content:
            application/json:
              schema:
                oneOf:
                  - $ref: "#/components/schemas/Cat"
                  - $ref: "#/components/schemas/Dog"
                discriminator:
                  propertyName: kind
components:
  schemas:
    Cat:
      type: object
      required: [kind]
      properties:
        kind:
          const: cat
    Dog:
      type: object
      required: [kind]
      properties:
        kind:
          const: dog
`,
		);

		const scaffold = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(scaffold.code).toBe(0);
		expect(readFileSync(join(cwd, "src/routes/pets/schemas.ts"), "utf8")).toContain(
			'z.discriminatedUnion("kind", [Cat, Dog])',
		);

		const drift = await run(["openapi", "check"], { cwd });
		expect(drift.stderr ?? "").toBe("");
		expect(drift.code).toBe(0);
	});

	it("keeps drift checks clean when users add zod refinement chains", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-refined-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });

		const schemaFile = join(cwd, "src/routes/users/schemas.ts");
		const schemas = readFileSync(schemaFile, "utf8");
		writeFileSync(
			schemaFile,
			schemas.replace(
				"name: z.string()",
				'name: z.string().min(1).max(80).trim().regex(/^[^\\d]/).describe("Display name")',
			),
		);

		const drift = await run(["openapi", "check"], { cwd });
		expect(drift.code).toBe(0);
		expect(drift.stdout).toContain("No drift detected");
	});

	it("matches golden output for scaffolded route and schema files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-golden-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users/{id}:
    get:
      operationId: getUser
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
        - name: verbose
          in: query
          required: false
          schema:
            type: boolean
      responses:
        "200":
          description: A user
          content:
            application/json:
              schema:
                type: object
                required:
                  - id
                properties:
                  id:
                    type: string
        "404":
          description: Not found
          content:
            application/json:
              schema:
                type: object
                properties:
                  message:
                    type: string
    delete:
      operationId: deleteUser
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "204":
          description: Deleted
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(result.code).toBe(0);

		expect(readFileSync(join(cwd, "src/routes/users/$id/route.ts"), "utf8")).toMatchSnapshot(
			"golden route.ts",
		);
		expect(readFileSync(join(cwd, "src/routes/users/$id/schemas.ts"), "utf8")).toMatchSnapshot(
			"golden schemas.ts",
		);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toMatchSnapshot(
			"golden routes.gen.ts",
		);
	});

	it("reports undeclared response variants in consumer projects", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-consumer-compile-fail-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: () => ({ type: "undeclaredVariant", data: { ok: true } }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_RESULT_TYPE");
		expect(result.stderr).toContain("undeclaredVariant");
	});

	it("reports consumer type errors with actionable messages for outcome shapes", async () => {
		const compile = async (name: string, config: string) => {
			const cwd = mkdtempSync(join(tmpdir(), `routa-consumer-${name}-`));
			createTypeScriptProject(cwd);
			mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
			writeFileSync(
				join(cwd, "src/routes/status/route.ts"),
				`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
${config}
});
`,
			);
			return run(["check"], { cwd });
		};

		const data = await compile(
			"data-on-schema-less",
			`\tget: createRoute({
\t\tresponses: {
\t\t\tok: { status: 200, schema: z.object({ ok: z.boolean() }) },
\t\t\tgone: { status: 410 },
\t\t},
\t\trun: () => ({ type: "gone", data: { ok: false } }),
\t}),`,
		);
		const dynamic = await compile(
			"dynamic-type",
			`\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: () => {
\t\t\tconst type: string = "ok";
\t\t\treturn { type, data: { ok: true } };
\t\t},
\t}),`,
		);
		const missing = await compile(
			"missing-data",
			`\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: ({ response }) => response.ok(),
\t}),`,
		);

		for (const result of [data, dynamic, missing]) {
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain("TypeScript check failed.");
		}
		expect(data.stdout).toContain("Outcome gone declares no schema, so it cannot return data.");
		expect(dynamic.stdout).toContain("Type 'string' is not assignable to type '\"ok\"'.");
		expect(missing.stdout).toContain("Expected 1 arguments, but got 0.");
	});

	it("reports consumer type errors with actionable messages for response headers", async () => {
		const compile = async (name: string, responses: string, handler: string) => {
			const cwd = mkdtempSync(join(tmpdir(), `routa-consumer-${name}-`));
			createTypeScriptProject(cwd);
			mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
			writeFileSync(
				join(cwd, "src/routes/status/route.ts"),
				`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: { ${responses} },
\t\trun: ${handler},
\t}),
});
`,
			);
			return run(["check"], { cwd });
		};

		const valid = await compile(
			"headers-valid",
			'ok: { status: 200, schema: z.object({ ok: z.boolean() }), headers: z.object({ etag: z.string(), "x-total": z.number().optional() }) }',
			'({ response }) => response.ok({ ok: true }, { etag: "a" })',
		);
		const missing = await compile(
			"headers-missing",
			"ok: { status: 200, headers: z.object({ etag: z.string() }) }",
			'() => ({ type: "ok" })',
		);
		const undeclared = await compile(
			"headers-undeclared",
			"ok: { status: 200, schema: z.object({ ok: z.boolean() }) }",
			'() => ({ type: "ok", data: { ok: true }, headers: { etag: "a" } })',
		);
		const uppercase = await compile(
			"headers-uppercase",
			"ok: { status: 200, headers: z.object({ ETag: z.string() }) }",
			'() => ({ type: "ok", headers: { ETag: "a" } })',
		);

		expect(valid.code).toBe(0);
		for (const result of [missing, undeclared]) {
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain("TypeScript check failed.");
		}
		expect(undeclared.stdout).toContain(
			"'etag' does not exist in type 'HeadersNotDeclared<\"ok\">'",
		);
		// `routa check` reports the declaration before TypeScript runs.
		expect(uppercase.code).toBe(1);
		expect(uppercase.stderr).toContain("ROUTA_RESPONSE_HEADER_NAME");
	});

	it("reports consumer type errors with actionable messages for response cookies", async () => {
		const cookies = (secure: string) => `import { createCookie } from "@routa-ts/core";
import { z } from "zod";

export const session = createCookie({
\tname: "session",
\tschema: z.string(),
\thttpOnly: true,
\tsecure: ${secure},
\tsameSite: "none",
\tpath: "/",
});

export const theme = createCookie({
\tname: "theme",
\tschema: z.enum(["light", "dark"]),
\thttpOnly: false,
\tsecure: true,
\tsameSite: "lax",
\tpath: "/",
});
`;
		const compile = async (name: string, secure: string, responses: string, handler: string) => {
			const cwd = mkdtempSync(join(tmpdir(), `routa-consumer-${name}-`));
			createTypeScriptProject(cwd);
			mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
			writeFileSync(join(cwd, "src/cookies.ts"), cookies(secure));
			writeFileSync(
				join(cwd, "src/routes/status/route.ts"),
				`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { session, theme } from "../../cookies.js";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: { ${responses} },
\t\trun: ${handler},
\t}),
});
`,
			);
			return run(["check"], { cwd });
		};

		const valid = await compile(
			"cookies-valid",
			"true",
			"ok: { status: 200, cookies: [session] }",
			'() => ({ type: "ok", cookies: [session.set("a")] })',
		);
		const wrongHandle = await compile(
			"cookies-wrong-handle",
			"true",
			"ok: { status: 200, cookies: [session] }",
			'() => ({ type: "ok", cookies: [theme.set("dark")] })',
		);
		const undeclared = await compile(
			"cookies-undeclared",
			"true",
			"ok: { status: 200 }",
			'() => ({ type: "ok", cookies: [session.set("a")] })',
		);
		const insecure = await compile(
			"cookies-insecure",
			"false",
			"ok: { status: 200, cookies: [session] }",
			'() => ({ type: "ok" })',
		);

		expect(valid.code).toBe(0);
		expect(wrongHandle.code).not.toBe(0);
		expect(wrongHandle.stderr).toContain("TypeScript check failed.");
		expect(undeclared.stdout).toContain(
			"Outcome ok declares no cookies, so it cannot return cookies.",
		);
		// `routa check` reports the declaration rule before TypeScript runs.
		expect(insecure.code).toBe(1);
		expect(insecure.stderr).toContain("ROUTA_RESPONSE_COOKIE_RULE");
	});

	it("tells a consumer to return next()'s result unchanged", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-consumer-continuation-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const tagged = createMiddleware({
\trun: async ({ next }) => {
\t\tconst result = await next();
\t\treturn { ...result, headers: { "x-tag": "1" } };
\t},
});

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tmiddleware: [tagged],
\t\tresponses: { ok: { status: 200, schema: z.object({ ok: z.boolean() }) } },
\t\trun: ({ response }) => response.ok({ ok: true }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).not.toBe(0);
		expect(result.stderr).toContain("TypeScript check failed.");
		expect(result.stdout).toContain("Return the value next() resolved to, unchanged.");
	});

	it("reports extra fields in route run results", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-result-shape-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: () => {
\t\t\treturn {
\t\t\t\ttype: "success",
\t\t\t\ttimestamp: new Date().toISOString(),
\t\t\t\tdata: { ok: true },
\t\t\t};
\t\t},
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_RESULT_SHAPE");
		expect(result.stderr).toContain('unsupported field "timestamp"');
		expect(result.stderr).toContain("src/routes/status/route.ts");
	});

	it("reports undeclared route run result types", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-result-type-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/status"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/status")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ ok: z.boolean() }),
\t\t\t},
\t\t},
\t\trun: () => ({
\t\t\ttype: "succes",
\t\t\tdata: { ok: true },
\t\t}),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_RESULT_TYPE");
		expect(result.stderr).toContain('Run result type "succes" is not declared');
		expect(result.stderr).toContain('Use one of the declared result types: "success"');
	});

	it("reports undeclared middleware run result types", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-middleware-result-type-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const requireAuth = createMiddleware({
\trejects: {
\t\tunauthorized: {
\t\t\tstatus: 401,
\t\t\tschema: z.object({ message: z.string() }),
\t\t},
\t},
\trun: () => ({
\t\ttype: "unauthorize",
\t\tdata: { message: "Missing session" },
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_RESULT_TYPE");
		expect(result.stderr).toContain('Run result type "unauthorize" is not declared');
		expect(result.stderr).toContain('Use one of the declared result types: "unauthorized"');
	});

	it("rejects path keys with dot segments that would escape the project", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-traversal-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /../../outside/evil:
    get:
      operationId: escapeProject
      responses:
        "200":
          description: Escape
`,
		);

		const traversal = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(traversal.code).toBe(1);
		expect(traversal.stderr).toContain("ROUTA_OPENAPI_UNSAFE_PATH_SEGMENT");
		expect(existsSync(join(cwd, "..", "outside"))).toBe(false);

		writeOpenApiPaths(
			cwd,
			`  "/users/back\\\\slash":
    get:
      operationId: backslashSegment
      responses:
        "200":
          description: Backslash
`,
		);

		const backslash = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(backslash.code).toBe(1);
		expect(backslash.stderr).toContain("ROUTA_OPENAPI_UNSAFE_PATH_SEGMENT");
	});

	it("explains operations and responses that cannot be scaffolded", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-operation-response-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users:
    get: listUsers
`,
		);

		const invalidOperation = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(invalidOperation.code).toBe(1);
		expect(invalidOperation.stderr).toContain("ROUTA_OPENAPI_INVALID_OPERATION");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
`,
		);

		const missingResponses = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(missingResponses.code).toBe(1);
		expect(missingResponses.stderr).toContain("ROUTA_OPENAPI_MISSING_RESPONSES");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        default:
          description: Users
`,
		);

		const invalidStatus = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(invalidStatus.code).toBe(1);
		expect(invalidStatus.stderr).toContain("ROUTA_OPENAPI_INVALID_RESPONSE_STATUS");
		expect(invalidStatus.stderr).toContain("Use explicit numeric HTTP status strings");
	});

	it("explains path parameter mismatches", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-path-params-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users/{id}:
    get:
      operationId: getUser
      responses:
        "200":
          description: User
`,
		);

		const missingParam = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(missingParam.code).toBe(1);
		expect(missingParam.stderr).toContain("ROUTA_OPENAPI_MISSING_PATH_PARAMETER");
		expect(missingParam.stderr).toContain('missing path parameter "id"');

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: Users
`,
		);

		const unusedParam = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(unusedParam.code).toBe(1);
		expect(unusedParam.stderr).toContain("ROUTA_OPENAPI_UNUSED_PATH_PARAMETER");
		expect(unusedParam.stderr).toContain('Path parameter "id" is declared but not used');

		writeOpenApiPaths(
			cwd,
			`  /users/{id}:
    get:
      operationId: getUser
      parameters:
        - name: id
          in: path
          schema:
            type: string
      responses:
        "200":
          description: User
`,
		);

		const optionalParam = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(optionalParam.code).toBe(1);
		expect(optionalParam.stderr).toContain("ROUTA_OPENAPI_PATH_PARAMETER_REQUIRED");
	});

	it("explains malformed request and response content", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-content-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users:
    post:
      operationId: createUser
      requestBody:
        content: []
      responses:
        "201":
          description: Created
`,
		);

		const invalidRequest = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(invalidRequest.code).toBe(1);
		expect(invalidRequest.stderr).toContain("ROUTA_OPENAPI_INVALID_REQUEST_BODY");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content: []
`,
		);

		const invalidResponse = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(invalidResponse.code).toBe(1);
		expect(invalidResponse.stderr).toContain("ROUTA_OPENAPI_INVALID_RESPONSE_CONTENT");
	});

	it("explains unsupported schemas and refs", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-schema-ref-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                oneOf:
                  - type: string
`,
		);

		const oneOf = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(oneOf.code).toBe(1);
		expect(oneOf.stderr).toContain("ROUTA_OPENAPI_UNSUPPORTED_SCHEMA");
		expect(oneOf.stderr).toContain("oneOf needs a discriminator.propertyName");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                type: object
                properties:
                  name:
                    type: string
                additionalProperties:
                  type: string
`,
		);

		const additionalProperties = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(additionalProperties.code).toBe(1);
		expect(additionalProperties.stderr).toContain("additionalProperties is only supported");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/MissingUser"
`,
		);

		const missingRef = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(missingRef.code).toBe(1);
		expect(missingRef.stderr).toContain("ROUTA_OPENAPI_MISSING_REF");
		expect(missingRef.stderr).toContain("#/components/schemas/MissingUser");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                type: ["object"]
                properties:
                  name:
                    oneOf:
                      - type: string
`,
		);

		const typeArraySingle = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(typeArraySingle.code).toBe(1);
		expect(typeArraySingle.stderr).toContain("ROUTA_OPENAPI_UNSUPPORTED_SCHEMA");
		expect(typeArraySingle.stderr).toContain("oneOf needs a discriminator.propertyName");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                type: ["object", "null"]
                properties:
                  name:
                    oneOf:
                      - type: string
`,
		);

		const typeArrayNullable = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(typeArrayNullable.code).toBe(1);
		expect(typeArrayNullable.stderr).toContain("ROUTA_OPENAPI_UNSUPPORTED_SCHEMA");
		expect(typeArrayNullable.stderr).toContain("oneOf needs a discriminator.propertyName");

		writeOpenApiPaths(
			cwd,
			`  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                $ref: "./schemas.yaml#/User"
`,
		);

		const unsupportedRef = await run(["scaffold", "openapi.yaml"], { cwd });
		expect(unsupportedRef.code).toBe(1);
		expect(unsupportedRef.stderr).toContain("ROUTA_OPENAPI_UNSUPPORTED_REF");
		expect(unsupportedRef.stderr).toContain("#/components/schemas/User");
	});

	it("explains when no supported operations are present", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-no-ops-"));
		createTypeScriptProject(cwd);
		writeOpenApiPaths(
			cwd,
			`  /users:
    parameters: []
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_NO_SUPPORTED_OPERATIONS");
		expect(result.stderr).toContain("Add at least one supported HTTP method");
	});

	it("rejects OpenAPI operations without operationId", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-missing-operation-id-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    get:
      responses:
        "200":
          description: Users
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_MISSING_OPERATION_ID");
		expect(result.stderr).toContain("operationId: getUsers");
	});

	it("rejects duplicate operationIds", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-duplicate-operation-id-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    get:
      operationId: users
      responses:
        "200":
          description: Users
  /admins:
    get:
      operationId: users
      responses:
        "200":
          description: Admins
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_DUPLICATE_OPERATION_ID");
		expect(result.stderr).toContain("First used by GET /users");
		expect(result.stderr).toContain("Also used by GET /admins");
	});

	it("rejects generated names that are not valid TypeScript identifiers", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-invalid-identifier-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/123 bad name"
components:
  schemas:
    "123 bad name":
      type: object
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_INVALID_TYPESCRIPT_IDENTIFIER");
		expect(result.stderr).toContain("123BadName");
	});

	it("rejects unsupported OpenAPI media types before writing files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-unsupported-media-type-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    post:
      operationId: createUser
      requestBody:
        content:
          text/plain:
            schema:
              type: string
      responses:
        "201":
          description: Created
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Unsupported request media type");
	});

	it("rejects mixed unsupported OpenAPI media types before writing files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-mixed-media-type-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    post:
      operationId: createUser
      requestBody:
        content:
          application/json:
            schema:
              type: object
          text/plain:
            schema:
              type: string
      responses:
        "201":
          description: Created
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Unsupported request media type");
		expect(existsSync(join(cwd, "src/routes/users/route.ts"))).toBe(false);
	});

	it("rejects GET request bodies before writing scaffold files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-get-body-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    get:
      operationId: listUsers
      requestBody:
        content:
          application/json:
            schema:
              type: object
      responses:
        "200":
          description: Users
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("GET /users cannot declare a request body");
		expect(existsSync(join(cwd, "src/routes/users/route.ts"))).toBe(false);
	});

	it("rejects explicit OPTIONS operations in scaffold input", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-scaffold-options-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    options:
      operationId: userOptions
      responses:
        "204":
          description: Automatically generated
`,
		);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_OPENAPI_OPTIONS_AUTOMATIC");
		expect(result.stderr).toContain("Remove the options operation");
		expect(existsSync(join(cwd, "src/routes/users/route.ts"))).toBe(false);
	});

	it("refuses to overwrite unmanaged route files during scaffold", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-unmanaged-conflict-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(join(cwd, "src/routes/users/route.ts"), "export default {};\n");
		writeSimpleUsersOpenApi(cwd);

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_SCAFFOLD_UNMANAGED_FILE");
		expect(result.stderr).toContain(
			"Routa can only overwrite files tracked in .routa/manifest.json",
		);
	});

	it("refuses to overwrite modified generated route files during regeneration", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-modified-conflict-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(join(cwd, "src/routes/users/route.ts"), "export default {};\n");

		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_SCAFFOLD_MODIFIED_GENERATED_FILE");
		expect(result.stderr).toContain("changed since the last Routa manifest hash");
	});

	it("regenerates modified routes metadata without treating it as user code", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-routes-gen-rewrite-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(join(cwd, ".routa/routes.gen.ts"), "export const routaRoutes = [];\n");
		writeUsersAndItemOpenApi(cwd);

		const preview = await run(["scaffold", "openapi.yaml", "--preview"], { cwd });
		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(preview.code).toBe(0);
		expect(preview.stdout).toContain("~ update .routa/routes.gen.ts");
		expect(preview.stdout).toContain("framework metadata will be regenerated");
		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain('"/users/:id"');
	});

	it("explains when regeneration cannot prove ownership because the manifest is missing", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-missing-manifest-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		unlinkSync(join(cwd, ".routa/manifest.json"));

		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_SCAFFOLD_UNMANAGED_FILE");
		expect(result.stderr).toContain("restore .routa/manifest.json");
	});

	it("requires preview or confirmation before regenerating an existing project", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-regen-confirm-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });

		const result = await run(["scaffold", "openapi.yaml"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("Regeneration requires preview or confirmation");
	});

	it("previews regeneration without writing new files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-regen-preview-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeUsersAndItemOpenApi(cwd);

		const result = await run(["scaffold", "openapi.yaml", "--preview"], { cwd });

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("Previewed");
		expect(result.stdout).toContain("Preview diff:");
		expect(result.stdout).toContain("+ add src/routes/users/$id/route.ts");
		expect(result.stdout).toContain("~ update .routa/manifest.json");
		expect(result.stdout).toContain("@@ line");
		expect(result.stdout).toContain("- ");
		expect(result.stdout).toContain("+ ");
		expect(() => readFileSync(join(cwd, "src/routes/users/$id/route.ts"), "utf8")).toThrow();
		expect(existsSync(join(cwd, "src/routes/users/$id"))).toBe(false);
	});

	it("previews regeneration conflicts without overwriting modified generated files", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-regen-preview-conflict-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(join(cwd, "src/routes/users/route.ts"), "export default {};\n");

		const result = await run(["scaffold", "openapi.yaml", "--preview"], { cwd });

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("! conflict src/routes/users/route.ts");
		expect(readFileSync(join(cwd, "src/routes/users/route.ts"), "utf8")).toBe(
			"export default {};\n",
		);
	});

	it("regenerates safely when adding a new OpenAPI route", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-regen-add-route-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeUsersAndItemOpenApi(cwd);

		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, "src/routes/users/$id/route.ts"), "utf8")).toContain(
			"get: createRoute",
		);
		expect(readFileSync(join(cwd, ".routa/manifest.json"), "utf8")).toContain(
			"src/routes/users/$id/route.ts",
		);
		expect(readFileSync(join(cwd, ".routa/manifest.json"), "utf8")).toContain(
			".routa/routes.gen.ts",
		);
	});

	it("removes stale managed route files during regeneration", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-regen-remove-route-"));
		createTypeScriptProject(cwd);
		writeUsersAndItemOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeSimpleUsersOpenApi(cwd);

		const preview = await run(["scaffold", "openapi.yaml", "--preview"], { cwd });
		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(preview.code).toBe(0);
		expect(preview.stdout).toContain("- remove src/routes/users/$id/route.ts");
		expect(result.code).toBe(0);
		expect(existsSync(join(cwd, "src/routes/users/$id/route.ts"))).toBe(false);
		expect(existsSync(join(cwd, "src/routes/users/$id/schemas.ts"))).toBe(false);
		expect(readFileSync(join(cwd, ".routa/manifest.json"), "utf8")).not.toContain(
			"src/routes/users/$id/route.ts",
		);
	});

	it("previews modified stale files as conflicts and applies no partial mutation", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-regen-stale-conflict-"));
		createTypeScriptProject(cwd);
		writeUsersAndItemOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		const manifestBefore = readFileSync(join(cwd, ".routa/manifest.json"), "utf8");
		writeFileSync(join(cwd, "src/routes/users/$id/route.ts"), "export const localEdit = true;\n");
		writeSimpleUsersOpenApi(cwd);

		const preview = await run(["scaffold", "openapi.yaml", "--preview"], { cwd });
		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(preview.code).toBe(0);
		expect(preview.stdout).toContain(
			`! conflict ${join("src", "routes", "users", "$id", "route.ts")}`,
		);
		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_SCAFFOLD_MODIFIED_GENERATED_FILE");
		expect(readFileSync(join(cwd, "src/routes/users/$id/route.ts"), "utf8")).toBe(
			"export const localEdit = true;\n",
		);
		expect(readFileSync(join(cwd, ".routa/manifest.json"), "utf8")).toBe(manifestBefore);
	});

	it.each(["retained", "stale"])(
		"preserves files when a %s route has no manifest hash",
		async (kind) => {
			const cwd = mkdtempSync(join(tmpdir(), "routa-regen-missing-hash-"));
			createTypeScriptProject(cwd);
			writeUsersAndItemOpenApi(cwd);
			expect((await run(["scaffold", "openapi.yaml"], { cwd })).code).toBe(0);
			const path =
				kind === "stale"
					? join("src", "routes", "users", "$id", "route.ts")
					: join("src", "routes", "users", "route.ts");
			const manifestPath = join(cwd, ".routa/manifest.json");
			const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
			for (const entry of manifest.generated) {
				if (entry.path === path) delete entry.sha256;
			}
			writeFileSync(manifestPath, JSON.stringify(manifest));
			writeFileSync(join(cwd, path), "export const localEdit = true;\n");
			const paths = [
				".routa/manifest.json",
				...manifest.generated.map((entry: { path: string }) => entry.path),
			];
			const before = paths.map((file) => readFileSync(join(cwd, file), "utf8"));
			writeSimpleUsersOpenApi(cwd);

			const preview = await run(["scaffold", "openapi.yaml", "--preview"], { cwd });
			const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

			expect(preview.code).toBe(0);
			expect(preview.stdout).toContain(`! conflict ${path}`);
			expect(preview.stdout).toContain("manifest hash is missing");
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("ROUTA_SCAFFOLD_MODIFIED_GENERATED_FILE");
			expect(paths.map((file) => readFileSync(join(cwd, file), "utf8"))).toEqual(before);
		},
	);

	it("preserves clean stale files when a retained route has a conflict", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-regen-all-or-nothing-"));
		createTypeScriptProject(cwd);
		writeUsersAndItemOpenApi(cwd);
		expect((await run(["scaffold", "openapi.yaml"], { cwd })).code).toBe(0);
		writeFileSync(join(cwd, "src/routes/users/route.ts"), "export const localEdit = true;\n");
		const paths = [
			"src/routes/users/route.ts",
			"src/routes/users/schemas.ts",
			"src/routes/users/$id/route.ts",
			"src/routes/users/$id/schemas.ts",
			".routa/routes.gen.ts",
			".routa/openapi-baseline.json",
			".routa/manifest.json",
		];
		const before = paths.map((path) => readFileSync(join(cwd, path), "utf8"));
		writeSimpleUsersOpenApi(cwd);

		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_SCAFFOLD_MODIFIED_GENERATED_FILE");
		expect(paths.map((path) => readFileSync(join(cwd, path), "utf8"))).toEqual(before);
	});

	it("preserves user-owned business logic files during regeneration", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-user-owned-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		mkdirSync(join(cwd, "services"), { recursive: true });
		writeFileSync(join(cwd, "services/users.ts"), "export const owner = 'app';\n");
		writeUsersAndItemOpenApi(cwd);

		const result = await run(["scaffold", "openapi.yaml", "--yes"], { cwd });

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, "services/users.ts"), "utf8")).toBe(
			"export const owner = 'app';\n",
		);
		expect(readFileSync(join(cwd, ".routa/manifest.json"), "utf8")).not.toContain(
			"services/users.ts",
		);
	});

	it("passes openapi check when source matches scaffold baseline", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-clean-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });

		const result = await run(["openapi", "check"], { cwd });

		expect(result.code).toBe(0);
		expect(result.stdout).toContain("No drift detected");
	});

	it("reports openapi drift when a route response status changes", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-drift-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		const routeFile = join(cwd, "src/routes/users/route.ts");
		writeFileSync(routeFile, readFileSync(routeFile, "utf8").replace("status: 200", "status: 201"));

		const result = await run(["openapi", "check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("OPENAPI_DRIFT");
		expect(result.stderr).toContain("GET /users response 201");
	});

	it("reports openapi drift when a route method is removed", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-method-drift-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import type { z } from "zod";
import { ListUsersResponse } from "./schemas.js";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: ListUsersResponse,
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: [] as z.output<typeof ListUsersResponse> }),
\t}),
});
`,
		);

		const result = await run(["openapi", "check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("OPENAPI_DRIFT");
		expect(result.stderr).toContain("POST /users removed");
	});

	it("reports openapi drift when a route method is added", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-method-added-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { CreateUserResponse, ListUsersResponse } from "./schemas.js";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: ListUsersResponse,
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: [] as z.output<typeof ListUsersResponse> }),
\t}),
\tpost: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 201,
\t\t\t\tschema: CreateUserResponse,
\t\t\t},
\t\t},
\t\trun: async () => ({
\t\t\ttype: "success",
\t\t\tdata: {} as z.output<typeof CreateUserResponse>,
\t\t}),
\t}),
\tdelete: createRoute({
\t\tresponses: {
\t\t\tsuccess: { status: 204 },
\t\t},
\t\trun: () => ({ type: "success" }),
\t}),
});
`,
		);

		const result = await run(["openapi", "check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("OPENAPI_DRIFT");
		expect(result.stderr).toContain("DELETE /users added");
	});

	it("fails openapi check when the route graph has diagnostics", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-invalid-graph-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: {},
\t\trun: async () => ({ type: "success", data: null }),
\t}),
});
`,
		);

		const result = await run(["openapi", "check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_MISSING_SUCCESS_RESPONSE");
	});

	it("generates OpenAPI params, request bodies, and JSON response content from routes", () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-shape-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users/$id"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/$id/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/users/:id")({
\tpatch: createRoute({
\t\tinput: {
\t\t\tparams: z.object({ id: z.string() }),
\t\t\tbody: z.object({ name: z.string() }),
\t\t},
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: z.object({ id: z.string() }),
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: { id: "user_1" } }),
\t}),
});
`,
		);

		const openapi = generateOpenApi(cwd);
		const operation = openapi.paths?.["/users/{id}"]?.patch;

		expect(operation?.parameters).toEqual([
			{
				name: "id",
				in: "path",
				required: true,
				schema: { type: "string" },
			},
		]);
		expect(operation?.requestBody).toEqual({
			required: true,
			content: {
				"application/json": {
					schema: {
						type: "object",
						required: ["name"],
						properties: {
							name: { type: "string" },
						},
					},
				},
			},
		});
		expect(operation?.responses?.["200"]).toEqual({
			description: "Success",
			headers: identity,
			content: {
				"application/json": {
					schema: {
						type: "object",
						required: ["id"],
						properties: {
							id: { type: "string" },
						},
					},
				},
			},
		});
	});

	it("omits JSON response content for bodyless outcomes and describes every response", () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-bodyless-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users/$id"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/$id/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/users/:id")({
\tget: createRoute({
\t\tresponses: {
\t\t\tok: { status: 200, schema: z.object({ id: z.string() }) },
\t\t\tnotModified: { status: 304 },
\t\t\tuserGone: { status: 410, description: "The user was removed." },
\t\t},
\t\trun: ({ response }) => response.notModified(),
\t}),
\tdelete: createRoute({
\t\tresponses: {
\t\t\tdeleted: { status: 204, description: "The user was deleted." },
\t\t\treset: { status: 205 },
\t\t},
\t\trun: ({ response }) => response.deleted(),
\t}),
});
`,
		);

		const openapi = generateOpenApi(cwd);
		const get = openapi.paths?.["/users/{id}"]?.get?.responses;
		const del = openapi.paths?.["/users/{id}"]?.delete?.responses;

		expect(openapi).not.toHaveProperty("x-routa-diagnostics");
		expect(get?.["200"]).toEqual({
			description: "Ok",
			headers: identity,
			content: {
				"application/json": {
					schema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
				},
			},
		});
		expect(get?.["304"]).toEqual({ description: "Not modified", headers: identity });
		expect(get?.["410"]).toEqual({ description: "The user was removed.", headers: identity });
		expect(del?.["204"]).toEqual({ description: "The user was deleted.", headers: identity });
		expect(del?.["205"]).toEqual({ description: "Reset", headers: identity });
	});

	it("documents schema-less middleware rejects without content", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-bodyless-reject-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/users"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users/middleware.ts"),
			`import { createMiddleware } from "@routa-ts/core";

export const requireAuth = createMiddleware({
\trejects: {
\t\tunauthorized: { status: 401, description: "Sign in first." },
\t\ttooManyRequests: { status: 429 },
\t},
\trun: ({ next }) => next(),
});
`,
		);
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({ id: z.string() }) } },
\t\trun: () => ({ type: "ok", data: { id: "1" } }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });
		const responses = generateOpenApi(cwd).paths?.["/users"]?.get?.responses;

		expect(result.code).toBe(0);
		expect(readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8")).toContain(
			'"type": "tooManyRequests"',
		);
		expect(responses?.["401"]).toEqual({ description: "Sign in first.", headers: identity });
		expect(responses?.["429"]).toEqual({ description: "Too many requests", headers: identity });
	});

	it("rejects outcome declarations that HTTP or the method forbids", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-outcome-rules-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/items"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/items/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/items")({
\tget: createRoute({
\t\tresponses: {
\t\t\tok: { status: 200, schema: z.object({ id: z.string() }) },
\t\t\tearly: { status: 103 },
\t\t\tempty: { status: 204, schema: z.null() },
\t\t},
\t\trun: () => ({ type: "ok", data: { id: "1" } }),
\t}),
\tpost: createRoute({
\t\tresponses: {
\t\t\tcreated: { status: 201 },
\t\t\tunchanged: { status: 304 },
\t\t},
\t\trun: () => ({ type: "created" }),
\t}),
\thead: createRoute({
\t\tresponses: { ok: { status: 200, schema: z.object({}) } },
\t\trun: () => ({ type: "ok", data: {} }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("ROUTA_RESPONSE_INFORMATIONAL_STATUS");
		expect(result.stderr).toContain('Outcome "early" on GET /items uses informational status 103');
		expect(result.stderr).toContain(
			'Outcome "empty" on GET /items declares a schema, but status 204 has no body.',
		);
		expect(result.stderr).toContain("ROUTA_RESPONSE_NOT_MODIFIED_METHOD");
		expect(result.stderr).toContain(
			'Outcome "unchanged" on POST /items uses status 304, which is valid only for GET and HEAD.',
		);
		expect(result.stderr).toContain(
			'Outcome "ok" on HEAD /items declares a schema, but HEAD responses have no body.',
		);
	});

	it("rejects forbidden body schemas written as shorthand properties", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-outcome-shorthand-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes/items"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/items/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

const schema = z.string();

export default createRouteRoot("/items")({
\tget: createRoute({
\t\tresponses: {
\t\t\tempty: { status: 204, schema },
\t\t\treset: { status: 205, schema },
\t\t\tunchanged: { status: 304, schema },
\t\t},
\t\trun: () => ({ type: "empty" }),
\t}),
\thead: createRoute({
\t\tresponses: { ok: { status: 200, schema } },
\t\trun: () => ({ type: "ok", data: "x" }),
\t}),
});
`,
		);

		const result = await run(["check"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain(
			'Outcome "empty" on GET /items declares a schema, but status 204 has no body.',
		);
		expect(result.stderr).toContain(
			'Outcome "reset" on GET /items declares a schema, but status 205 has no body.',
		);
		expect(result.stderr).toContain(
			'Outcome "unchanged" on GET /items declares a schema, but status 304 has no body.',
		);
		expect(result.stderr).toContain(
			'Outcome "ok" on HEAD /items declares a schema, but HEAD responses have no body.',
		);
	});

	it("generates operationIds from the method and path, not from the OpenAPI baseline", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-operation-id-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });

		const openapi = generateOpenApi(cwd);

		expect(openapi.paths?.["/users"]?.get?.operationId).toBe("getUsers");
		expect(openapi.paths?.["/users"]?.post?.operationId).toBe("postUsers");
		expect((await run(["openapi", "check"], { cwd })).code).toBe(0);
	});

	it("reports removed methods in openapi breaking checks", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-breaking-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(
			join(cwd, "src/routes/users/route.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
import { ListUsersResponse } from "./schemas.js";

export default createRouteRoot("/users")({
\tget: createRoute({
\t\tresponses: {
\t\t\tsuccess: {
\t\t\t\tstatus: 200,
\t\t\t\tschema: ListUsersResponse,
\t\t\t},
\t\t},
\t\trun: async () => ({ type: "success", data: [] }),
\t}),
});
`,
		);

		const result = await run(["openapi", "breaking"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("OPENAPI_REMOVED_OPERATION");
		expect(result.stderr).toContain("POST /users");
		expect(result.stderr).toContain("--update-baseline");
	});

	it("discovers flat collection and dynamic route files", () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-flat-routes-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/users.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
export default createRouteRoot("/users")({ get: createRoute({ responses: {}, run: () => ({ type: "success", data: null }) }) });
`,
		);
		writeFileSync(
			join(cwd, "src/routes/tasks.$id.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
export default createRouteRoot("/tasks/:id")({ get: createRoute({ responses: {}, run: () => ({ type: "success", data: null }) }) });
`,
		);

		const result = validateProject(cwd, { write: false });

		expect(result.routes.map((route) => route.path).sort()).toEqual(["/tasks/:id", "/users"]);
	});

	it("reports query parameters that become required in openapi breaking checks", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-required-input-"));
		createTypeScriptProject(cwd);
		writeFileSync(
			join(cwd, "openapi.yaml"),
			`openapi: 3.1.0
info:
  title: Users API
  version: 1.0.0
paths:
  /users:
    get:
      operationId: listUsers
      parameters:
        - name: status
          in: query
          required: false
          schema:
            type: string
      responses:
        "200":
          description: OK
          content:
            application/json:
              schema:
                type: array
                items:
                  type: string
`,
		);
		await run(["scaffold", "openapi.yaml"], { cwd });
		const schemas = join(cwd, "src/routes/users/schemas.ts");
		writeFileSync(
			schemas,
			readFileSync(schemas, "utf8").replace("z.string().optional()", "z.string()"),
		);

		const result = await run(["openapi", "breaking"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("OPENAPI_REQUIRED_INPUT");
		expect(result.stderr).toContain('GET /users query parameter "status" became required');
	});

	it("reports newly declared middleware security as a breaking change", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-auth-breaking-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		const route = join(cwd, "src/routes/users/route.ts");
		writeFileSync(
			route,
			readFileSync(route, "utf8")
				.replace(
					'import { createRoute, createRouteRoot } from "@routa-ts/core";',
					'import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";\n\nconst requireAuth = createMiddleware({ openapi: { security: [{ bearerAuth: [] }], permissions: ["users.read"] } });',
				)
				.replace("get: createRoute({", "get: createRoute({\n\t\tmiddleware: [requireAuth],"),
		);

		const result = await run(["openapi", "breaking"], { cwd });

		expect(result.code).toBe(1);
		expect(result.stderr).toContain("OPENAPI_TIGHTER_AUTH: GET /users now requires authentication");
	});

	it("emits route deprecation metadata into OpenAPI", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-openapi-deprecation-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		const route = join(cwd, "src/routes/users/route.ts");
		writeFileSync(
			route,
			readFileSync(route, "utf8").replace(
				"get: createRoute({",
				'get: createRoute({\n\t\tdeprecation: { sunset: "2027-01-01", replacement: "https://v2.example.com/users" },',
			),
		);

		const operation = generateOpenApi(cwd).paths?.["/users"]?.get;

		expect(operation).toMatchObject({ deprecated: true, "x-routa-sunset": "2027-01-01" });
	});

	it("validates local and external deprecation replacements", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-deprecation-replacements-"));
		createTypeScriptProject(cwd);
		mkdirSync(join(cwd, "src/routes"), { recursive: true });
		writeFileSync(
			join(cwd, "src/routes/status.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
export default createRouteRoot("/status")({ get: createRoute({ responses: {}, run: () => ({ type: "success", data: null }) }) });
`,
		);
		writeFileSync(
			join(cwd, "src/routes/legacy.ts"),
			`import { createRoute, createRouteRoot } from "@routa-ts/core";
export default createRouteRoot("/legacy")({ get: createRoute({ deprecation: { replacement: "/missing" }, responses: {}, run: () => ({ type: "success", data: null }) }) });
`,
		);

		const missing = await run(["check"], { cwd });
		expect(missing.code).toBe(1);
		expect(missing.stderr).toContain("ROUTA_DEPRECATION_REPLACEMENT_ROUTE_NOT_FOUND");

		writeFileSync(
			join(cwd, "src/routes/legacy.ts"),
			readFileSync(join(cwd, "src/routes/legacy.ts"), "utf8").replace('"/missing"', '"next-api"'),
		);
		const invalidUrl = await run(["check"], { cwd });
		expect(invalidUrl.code).toBe(1);
		expect(invalidUrl.stderr).toContain("ROUTA_DEPRECATION_REPLACEMENT_URL_INVALID");

		writeFileSync(
			join(cwd, "src/routes/legacy.ts"),
			readFileSync(join(cwd, "src/routes/legacy.ts"), "utf8").replace('"next-api"', '"/status"'),
		);
		expect(
			validateProject(cwd, { write: false }).diagnostics.some((diagnostic) =>
				diagnostic.code.startsWith("ROUTA_DEPRECATION_"),
			),
		).toBe(false);
	});

	it("generates body route contracts that typecheck in a consumer project", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "routa-consumer-typecheck-"));
		createTypeScriptProject(cwd);
		writeSimpleUsersOpenApi(cwd);
		await run(["scaffold", "openapi.yaml"], { cwd });
		writeFileSync(
			join(cwd, "tsconfig.json"),
			JSON.stringify(
				{
					compilerOptions: {
						target: "ES2022",
						module: "NodeNext",
						moduleResolution: "NodeNext",
						strict: true,
						skipLibCheck: true,
						paths: {
							"@routa-ts/core": [join(repoRoot, "packages/core/src/index.ts")],
							zod: [join(repoRoot, "packages/core/node_modules/zod/index.d.ts")],
						},
					},
					include: ["src/routes/**/*.ts"],
				},
				null,
				"\t",
			),
		);

		const result = spawnSync("vp", ["exec", "tsc", "-p", join(cwd, "tsconfig.json"), "--noEmit"], {
			cwd: repoRoot,
			encoding: "utf8",
		});

		expect(withoutPnpmWarnings(result.stderr)).toBe("");
		expect(result.stdout).toBe("");
		expect(result.status).toBe(0);
	});
});

function withoutPnpmWarnings(output: string): string {
	if (output.startsWith('[WARN] The "pnpm" field in package.json is no longer read by pnpm.')) {
		return "";
	}

	return output
		.split("\n")
		.filter((line) => line && !line.startsWith("[WARN]"))
		.join("\n");
}

function createTypeScriptProject(cwd: string): void {
	mkdirSync(join(cwd, "src"), { recursive: true });
	mkdirSync(join(cwd, "node_modules/@routa-ts"), { recursive: true });
	symlinkSync(join(repoRoot, "packages/core"), join(cwd, "node_modules/@routa-ts/core"), "dir");
	writeFileSync(
		join(cwd, "package.json"),
		JSON.stringify(
			{
				type: "module",
				dependencies: {
					"@routa-ts/cli": "workspace:*",
					"@routa-ts/core": "workspace:*",
					zod: "^4.6.7",
				},
				devDependencies: {
					typescript: "7.0.2",
				},
			},
			null,
			"\t",
		),
	);
	writeFileSync(
		join(cwd, "tsconfig.json"),
		JSON.stringify(
			{
				compilerOptions: {
					target: "ES2022",
					module: "NodeNext",
					moduleResolution: "NodeNext",
					strict: true,
					skipLibCheck: true,
					paths: {
						"@routa-ts/core": [join(repoRoot, "packages/core/src/index.ts")],
						"@routa-ts/core/hono": [join(repoRoot, "packages/core/src/hono.ts")],
						zod: [join(repoRoot, "packages/core/node_modules/zod/index.d.ts")],
					},
				},
				include: ["src/**/*.ts", ".routa/**/*.ts"],
			},
			null,
			"\t",
		),
	);
	writeFileSync(
		join(cwd, "src/routa.ts"),
		`import { createRouta } from "@routa-ts/core";

export default createRouta({
\tport: 3000,
});
`,
	);
}

function writeCompiledRuntimeFiles(cwd: string, sourceFiles: readonly string[]): void {
	for (const sourceFile of sourceFiles) {
		const outputFile = join(cwd, "dist", sourceFile.replace(/\.ts$/, ".js"));
		mkdirSync(dirname(outputFile), { recursive: true });
		writeFileSync(outputFile, "export default {};\n");
	}
}

function writeSimpleUsersOpenApi(cwd: string): void {
	writeFileSync(join(cwd, "openapi.yaml"), simpleUsersOpenApi());
}

function writeUsersAndItemOpenApi(cwd: string): void {
	writeFileSync(
		join(cwd, "openapi.yaml"),
		`${simpleUsersOpenApi()}
  /users/{id}:
    get:
      operationId: getUserById
      parameters:
        - name: id
          in: path
          required: true
          schema:
            type: string
      responses:
        "200":
          description: User
          content:
            application/json:
              schema:
                type: object
`,
	);
}

function writeOpenApiPaths(cwd: string, paths: string): void {
	writeFileSync(
		join(cwd, "openapi.yaml"),
		`openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
${paths}`,
	);
}

function simpleUsersOpenApi(): string {
	return `openapi: 3.1.0
info:
  title: Users API
  version: 0.0.0
paths:
  /users:
    get:
      operationId: listUsers
      responses:
        "200":
          description: Users
          content:
            application/json:
              schema:
                type: array
                items:
                  type: object
    post:
      operationId: createUser
      responses:
        "201":
          description: Created
          content:
            application/json:
              schema:
                type: object
`;
}

async function waitForMtimeTick(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 20));
}
