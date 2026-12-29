import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { project } from "../test/project.js";
import { run } from "./index.js";
import { generateOpenApi } from "./openapi.js";
import { validateProject } from "./project.js";
import { createProjectApplication } from "./runtime.js";

const file = "src/routes/things/route.ts";
const contract = '{ responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) }';

/** A route file whose root holds `members`, after the declarations in `before`. */
function routeProject(members: string, before = "", files: Record<string, string> = {}): string {
	return project({
		"src/routa.ts":
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
		[file]: `import { createMiddleware, createRoute, createRouteRoot } from "@routa-ts/core";
${before}
const closed = createMiddleware({ rejects: { gone: { status: 410 } }, run: () => ({ type: "gone" }) });
void closed;

export default createRouteRoot("/things")({ ${members} });
`,
		...files,
	});
}

function check(cwd: string) {
	const { diagnostics, routes } = validateProject(cwd, { write: false });
	return {
		diagnostics: diagnostics.map((item) => `${item.code} ${item.message.split(" in ")[0]}`),
		methods: routes[0]?.methods,
	};
}

describe("route methods Routa cannot read", () => {
	const probe = `const getProbe = createRoute(${contract});`;

	it.each([
		["a const", "get: getProbe", probe],
		["a shorthand", "get", `const get = createRoute(${contract});`],
		["a spread const", "...probes", `const probes = { get: createRoute(${contract}) };`],
		["a spread call", "...probes()", `const probes = () => ({ get: createRoute(${contract}) });`],
		[
			"a conditional spread",
			"...(process.env.PROBE ? probes : {})",
			`const probes = { get: createRoute(${contract}) };`,
		],
		["a string-literal computed key", '["get"]: getProbe', probe],
		["a const computed key", "[method]: getProbe", `${probe}\nconst method = "get";`],
		[
			"a spread after the method, which replaces it",
			`get: createRoute(${contract}), ...probes`,
			`const probes = { get: createRoute(${contract}) };`,
		],
	])("reports a method given by %s", (_form, members, before) => {
		expect(check(routeProject(members, before)).diagnostics).toEqual([
			"ROUTA_ROUTE_METHOD_UNRESOLVED GET /things",
		]);
	});

	it("reports a method an imported spread adds", () => {
		const cwd = routeProject("...probes", 'import { probes } from "../../probes.js";', {
			"src/probes.ts": `import { createRoute } from "@routa-ts/core";\n\nexport const probes = { head: createRoute(${contract}) };\n`,
		});

		expect(check(cwd).diagnostics).toEqual(["ROUTA_ROUTE_METHOD_UNRESOLVED HEAD /things"]);
	});

	it("reads the method written after a spread that also sets it", () => {
		const cwd = routeProject(
			`...probes, get: createRoute(${contract})`,
			`const probes = { get: createRoute(${contract}) };`,
		);

		expect(check(cwd)).toEqual({ diagnostics: [], methods: ["GET"] });
	});

	it("reads route-file middleware from a spread that adds no method", async () => {
		const cwd = routeProject(
			`...shared, get: createRoute(${contract})`,
			'const gone = createMiddleware({ rejects: { gone: { status: 410 } }, run: () => ({ type: "gone" }) });\nconst shared = { middleware: [gone] };',
		);

		expect(check(cwd)).toEqual({ diagnostics: [], methods: ["GET"] });
		expect(Object.keys((generateOpenApi(cwd) as any).paths["/things"].get.responses)).toEqual([
			"204",
			"410",
		]);
		expect((await run(["generate"], { cwd })).code).toBe(0);
		const { application } = await createProjectApplication(cwd, cwd, "dev");
		onTestFinished(() => application.dispose());
		expect((await application.fetch(new Request("http://localhost/things"))).status).toBe(410);
	});
});

describe("route middleware Routa cannot read", () => {
	const defaults =
		'const gone = createMiddleware({ rejects: { gone: { status: 410 } }, run: () => ({ type: "gone" }) });\nconst defaults = () => ({ middleware: [gone] });';

	it.each([
		["the route root", `...defaults(), get: createRoute(${contract})`],
		["a method", `get: createRoute({ ...defaults(), ${contract.slice(1, -1)} })`],
	])("reports a spread that sets middleware on %s", (_place, members) => {
		expect(check(routeProject(members, defaults)).diagnostics).toEqual([
			expect.stringContaining("ROUTA_MIDDLEWARE_UNRESOLVED"),
		]);
	});

	it("accepts a spread that cannot set middleware", () => {
		const cwd = routeProject(
			`get: createRoute({ ...docs(), responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) })`,
			'const docs = () => ({ deprecation: { replacement: "GET /things" } }) as const;',
		);

		expect(check(cwd)).toEqual({ diagnostics: [], methods: ["GET"] });
	});
});
