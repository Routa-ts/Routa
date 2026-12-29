import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { project } from "../test/project.js";
import { run } from "./index.js";
import { generateOpenApi } from "./openapi.js";
import { validateProject } from "./project.js";
import { createProjectApplication } from "./runtime.js";

const file = "src/routes/things/$thingId/route.ts";

/**
 * `POST /things/:thingId`, whose folder middleware declares `middleware` as its input and whose
 * route declares `route`. Both parse the request; the handler answers 204.
 */
function inputProject(
	middleware: string,
	route = "",
	{ before = "", routeBefore = "", files = {} as Record<string, string>, handler = "" } = {},
): string {
	return project({
		"src/routa.ts":
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
		"src/routes/middleware.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";
${before}
export const scope = createMiddleware({
	${middleware && `input: ${middleware},`}
	run: ({ next }) => next(),
});
`,
		[file]: `import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
${routeBefore}

export default createRouteRoot("/things/:thingId")({
	post: createRoute({
		${route && `input: ${route},`}
		responses: { ok: { status: 204 } },
		run: (${handler ? "{ input }" : ""}) => { ${handler} return { type: "ok" }; },
	}),
});
`,
		...files,
	});
}

function check(cwd: string) {
	return validateProject(cwd, { write: false }).diagnostics.map(({ code, message, file: at }) => ({
		code,
		message,
		file: at,
	}));
}

function operation(cwd: string): Record<string, any> {
	expect(check(cwd)).toEqual([]);
	return (generateOpenApi(cwd) as any).paths["/things/{thingId}"].post;
}

/** The operation's parameters as `in name`, with `!` when required, and their schemas. */
function parameters(cwd: string): Record<string, unknown> {
	return Object.fromEntries(
		(operation(cwd).parameters as any[]).map((item) => [
			`${item.in} ${item.name}${item.required ? "!" : ""}`,
			item.schema,
		]),
	);
}

const body = (cwd: string) => operation(cwd).requestBody?.content["application/json"].schema;

describe("effective operation input", () => {
	it("documents every location a middleware declares, and records it in the route graph", async () => {
		const cwd = inputProject(`{
	params: z.object({ thingId: z.uuid() }),
	query: z.object({ page: z.coerce.number().optional() }),
	headers: z.object({ "x-tenant": z.string() }),
	cookies: z.object({ theme: z.enum(["light", "dark"]).optional() }),
	body: z.object({ reason: z.string() }),
}`);

		expect(parameters(cwd)).toEqual({
			"path thingId!": expect.objectContaining({ format: "uuid" }),
			"query page": { type: "number" },
			"header x-tenant!": { type: "string" },
			"cookie theme": { type: "string", enum: ["light", "dark"] },
		});
		expect(operation(cwd).requestBody).toMatchObject({ required: true });
		expect(body(cwd)).toEqual({
			type: "object",
			required: ["reason"],
			properties: { reason: { type: "string" } },
		});
		expect(validateProject(cwd, { write: false }).routes[0]!.inputs).toEqual({
			post: { params: true, query: true, headers: true, cookies: true, body: true },
		});
		const reference = await run(["routes", "--format", "json"], { cwd });
		expect(JSON.parse(reference.stdout!).routes[0].methods[0].inputs.headers).toBe(true);
	});

	it("combines different fields of one location, and requires a field any schema requires", () => {
		const cwd = inputProject(
			"{ query: z.object({ tenant: z.string(), page: z.string().optional() }) }",
			"{ query: z.object({ page: z.string(), sort: z.string().optional() }) }",
		);

		expect(parameters(cwd)).toEqual({
			"path thingId!": { type: "string" },
			"query tenant!": { type: "string" },
			"query page!": { type: "string" },
			"query sort": { type: "string" },
		});
	});

	it("keeps every constraint when both declare one field", () => {
		const cwd = inputProject(
			'{ params: z.object({ thingId: z.string() }), query: z.object({ code: z.enum(["a", "b"]) }) }',
			'{ params: z.object({ thingId: z.uuid() }), query: z.object({ code: z.enum(["b", "c"]) }) }',
		);

		expect(parameters(cwd)).toEqual({
			"path thingId!": expect.objectContaining({ type: "string", format: "uuid" }),
			"query code!": {
				allOf: [
					{ type: "string", enum: ["a", "b"] },
					{ type: "string", enum: ["b", "c"] },
				],
			},
		});
	});

	it("documents the typed schema when the other accepts any text", () => {
		const cwd = inputProject(
			"{ query: z.object({ page: z.string() }) }",
			"{ query: z.object({ page: z.coerce.number() }) }",
		);

		expect(parameters(cwd)).toMatchObject({ "query page!": { type: "number" } });
	});

	it("accepts text beside a typed parameter when a nullable string declares it", () => {
		const cwd = inputProject(
			"{ query: z.object({ page: z.string().nullable() }) }",
			"{ query: z.object({ page: z.coerce.number() }) }",
		);

		expect(parameters(cwd)).toMatchObject({ "query page!": { type: "number" } });
	});

	it("documents one body that satisfies the middleware and the route, as requests must", async () => {
		const cwd = inputProject(
			"{ body: z.object({ reason: z.string(), note: z.string().optional() }) }",
			"{ body: z.object({ amount: z.number(), note: z.string() }) }",
			{ handler: "const amount: number = input.body.amount; void amount;" },
		);

		expect(body(cwd)).toEqual({
			type: "object",
			required: ["reason", "amount", "note"],
			properties: {
				reason: { type: "string" },
				note: { type: "string" },
				amount: { type: "number" },
			},
		});
		expect((await run(["check"], { cwd })).stderr ?? "").toBe("");
		const { application } = await createProjectApplication(cwd, cwd, "dev");
		onTestFinished(() => application.dispose());
		const send = async (value: unknown) =>
			(
				await application.fetch(
					new Request("http://localhost/things/one", {
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify(value),
					}),
				)
			).status;
		expect(await send({ reason: "a", amount: 1, note: "n" })).toBe(204);
		expect(await send({ amount: 1, note: "n" })).toBe(400);
		expect(await send({ reason: "a", amount: 1 })).toBe(400);
	});

	it("keeps a strict or named body whole, beside the other", () => {
		const cwd = inputProject(
			"{ body: Audit }",
			"{ body: z.strictObject({ reason: z.string(), amount: z.number() }) }",
			{ before: "export const Audit = z.object({ reason: z.string() });\n" },
		);

		expect(body(cwd)).toEqual({
			allOf: [
				{ $ref: "#/components/schemas/Audit" },
				{
					type: "object",
					required: ["reason", "amount"],
					properties: { reason: { type: "string" }, amount: { type: "number" } },
					additionalProperties: false,
				},
			],
		});
	});

	it("documents one schema both declare once", () => {
		const schemas = {
			files: {
				"src/schemas/thing.ts":
					'import { z } from "zod";\n\nexport const Thing = z.object({ name: z.string() });\n',
			},
			before: 'import { Thing } from "../schemas/thing.js";\n',
		};
		const cwd = inputProject(
			"{ body: Thing }",
			"{ body: z.object({ name: z.string() }) }",
			schemas,
		);

		expect(body(cwd)).toEqual({ $ref: "#/components/schemas/Thing" });
	});

	it("leaves out an optional parameter a strict schema refuses", () => {
		const cwd = inputProject(
			"{ query: z.object({ trace: z.string().optional() }) }",
			"{ query: z.strictObject({ page: z.string() }) }",
		);

		expect(Object.keys(parameters(cwd))).toEqual(["path thingId!", "query page!"]);
	});

	it("reads an input object a const names", () => {
		const cwd = inputProject("scopeInput", "", {
			before: 'import { scopeInput } from "../shared/input.js";\n',
			files: {
				"src/shared/input.ts": `import { z } from "zod";

const Tenant = z.uuid();
export const scopeInput = { headers: z.object({ "x-tenant": Tenant }) };
`,
			},
		});

		expect(parameters(cwd)).toMatchObject({
			"header x-tenant!": { type: "string", format: "uuid" },
		});
		expect(validateProject(cwd, { write: false }).routes[0]!.inputs.post!.headers).toBe(true);
	});

	it.each([
		["different types", "body: z.object({ id: z.string() })", "body: z.object({ id: z.number() })"],
		[
			"enums with no value in common",
			'query: z.object({ mode: z.enum(["a", "b"]) })',
			'query: z.object({ mode: z.enum(["c"]) })',
		],
		[
			"a literal outside the other's enum",
			'query: z.object({ mode: z.literal("a") })',
			'query: z.object({ mode: z.enum(["b", "c"]) })',
		],
		[
			"a required key a strict object refuses",
			"body: z.object({ reason: z.string() })",
			"body: z.strictObject({ amount: z.number() })",
		],
		[
			"a required parameter a strict object refuses",
			"query: z.object({ tenant: z.string() })",
			"query: z.strictObject({ page: z.string() })",
		],
		["an object and an array", "body: z.object({})", "body: z.array(z.string())"],
		[
			"nested fields",
			"body: z.object({ owner: z.object({ id: z.string() }) })",
			"body: z.object({ owner: z.object({ id: z.number() }) })",
		],
		[
			"every union member",
			"body: z.union([z.string(), z.number()])",
			"body: z.object({ id: z.string() })",
		],
	])("reports %s, which no request satisfies", (_conflict, middleware, route) => {
		const location = middleware.split(":")[0];

		expect(check(inputProject(`{ ${middleware} }`, `{ ${route} }`))).toEqual([
			{
				code: "ROUTA_INPUT_CONFLICT",
				file,
				message: expect.stringMatching(
					new RegExp(`^POST /things/:thingId input ${location}.* middleware scope and the route`),
				),
			},
		]);
	});

	it("reports schemas no request satisfies when only the whole chain conflicts", () => {
		const cwd = inputProject('{ query: z.object({ mode: z.enum(["a", "b"]) }) }', "", {
			files: {
				"src/routes/things/middleware.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

const mode = z.enum(["b", "c"]);
export const second = createMiddleware({ input: { query: z.object({ mode }) }, run: ({ next }) => next() });
export const third = createMiddleware({ input: { query: z.object({ mode: z.enum(["a", "c"]) }) }, run: ({ next }) => next() });
`,
			},
		});

		expect(check(cwd)).toEqual([
			expect.objectContaining({
				code: "ROUTA_INPUT_CONFLICT",
				message: expect.stringContaining(
					"middleware scope, middleware second and middleware third",
				),
			}),
		]);
	});

	it("accepts schemas that disagree only on values a request can leave out", () => {
		for (const [middleware, route] of [
			[
				'{ query: z.object({ mode: z.enum(["a"]).optional() }) }',
				'{ query: z.object({ mode: z.enum(["b"]).optional() }) }',
			],
			["{ body: z.array(z.string()) }", "{ body: z.array(z.number()) }"],
			[
				"{ body: z.union([z.string(), z.object({ id: z.string() })]) }",
				"{ body: z.object({ id: z.string() }) }",
			],
		] as const) {
			expect(check(inputProject(middleware, route))).toEqual([]);
		}
	});

	it("reports a parameter whose combination OpenAPI cannot describe", () => {
		const cwd = inputProject(
			'{ query: z.object({ page: z.enum(["1", "2"]) }) }',
			"{ query: z.object({ page: z.coerce.number() }) }",
		);

		expect(check(cwd)).toEqual([
			{
				code: "ROUTA_SCHEMA_UNSUPPORTED",
				file,
				message: expect.stringContaining('input query "page"'),
			},
		]);
	});

	it("does not call text both sides can read a conflict", () => {
		const cwd = inputProject(
			'{ query: z.object({ page: z.union([z.literal("all"), z.coerce.number()]) }) }',
			'{ query: z.object({ page: z.enum(["1", "2"]) }) }',
		);

		// ?page=1 satisfies both, but one OpenAPI parameter cannot say so.
		expect(check(cwd).map((item) => item.code)).toEqual(["ROUTA_SCHEMA_UNSUPPORTED"]);
	});

	it("reports text no typed parameter reads as a conflict", () => {
		const cwd = inputProject(
			'{ query: z.object({ page: z.enum(["first", "last"]) }) }',
			"{ query: z.object({ page: z.coerce.number() }) }",
		);

		expect(check(cwd).map((item) => item.code)).toEqual(["ROUTA_INPUT_CONFLICT"]);
	});

	it.each([
		["empty text, which a number reads as zero", 'z.enum([""])', "z.coerce.number()"],
		["the text of a number", 'z.enum(["1.5"])', "z.coerce.number()"],
		["the text of a boolean", 'z.enum(["true"])', "z.stringbool()"],
		["a numeric literal's text", 'z.enum(["1"])', "z.union([z.literal(1), z.coerce.boolean()])"],
	])("does not call %s a conflict in a parameter", (_text, middleware, route) => {
		expect(
			check(
				inputProject(
					`{ query: z.object({ page: ${middleware} }) }`,
					`{ query: z.object({ page: ${route} }) }`,
				),
			).map((item) => item.code),
		).toEqual(["ROUTA_SCHEMA_UNSUPPORTED"]);
	});

	it.each([
		["null", "z.null()", "z.literal(null)", true],
		["null and text", "z.string()", "z.literal(null)", false],
		["an integer and a number", "z.number()", "z.literal(2)", true],
		["an integer and an integer schema", "z.int()", "z.literal(2)", true],
		["a fraction and an integer schema", "z.int()", "z.literal(1.5)", false],
		["a boolean", "z.boolean()", "z.literal(true)", true],
		["a boolean and text", "z.string()", "z.literal(true)", false],
		[
			"a literal and one union member",
			'z.union([z.number(), z.enum(["a"])])',
			'z.literal("a")',
			true,
		],
		[
			"a literal and no union member",
			'z.union([z.number(), z.enum(["a"])])',
			'z.literal("b")',
			false,
		],
	])("compares %s in a body", (_values, middleware, route, compatible) => {
		expect(
			check(
				inputProject(
					`{ body: z.object({ value: ${middleware} }) }`,
					`{ body: z.object({ value: ${route} }) }`,
				),
			).map((item) => item.code),
		).toEqual(compatible ? [] : ["ROUTA_INPUT_CONFLICT"]);
	});

	it("compares bodies without expanding the components they share", () => {
		const nested = Array.from({ length: 24 }, (_, index) =>
			index === 0
				? "export const N0 = z.object({ id: z.string() });"
				: `export const N${index} = z.object({ a: N${index - 1}, b: N${index - 1} });`,
		).join("\n");
		const started = performance.now();

		expect(body(inputProject("{ body: N23 }", "", { before: nested }))).toEqual({
			$ref: "#/components/schemas/N23",
		});
		// The route writes N23 out, so both declare the same content.
		expect(
			body(
				inputProject("{ body: N23 }", "{ body: z.object({ a: N22, b: N22 }) }", {
					before: 'import { N23 } from "../schemas/nested.js";\n',
					routeBefore: 'import { N22 } from "../../../schemas/nested.js";',
					files: {
						"src/schemas/nested.ts": `import { z } from "zod";\n${nested}\n`,
					},
				}),
			),
		).toEqual({ $ref: "#/components/schemas/N23" });
		expect(performance.now() - started).toBeLessThan(5000);
	});

	it("compares described references to shared components as cheaply", () => {
		const nested = Array.from({ length: 24 }, (_, index) =>
			index === 0
				? "export const N0 = z.object({ id: z.string() });"
				: `export const N${index} = z.object({ a: N${index - 1}.describe("left"), b: N${index - 1}.optional().describe("right") });`,
		).join("\n");
		const started = performance.now();

		expect(
			body(
				inputProject(
					"{ body: N23 }",
					'{ body: z.object({ a: N22.describe("left"), b: N22.optional().describe("right") }) }',
					{
						before: 'import { N23 } from "../schemas/nested.js";\n',
						routeBefore: 'import { N22 } from "../../../schemas/nested.js";',
						files: { "src/schemas/nested.ts": `import { z } from "zod";\n${nested}\n` },
					},
				),
			),
		).toEqual({ $ref: "#/components/schemas/N23" });
		expect(performance.now() - started).toBeLessThan(5000);
	});

	it.each([
		["in place", 'z.enum(["a"]).catch("a")', ""],
		["with a description", 'z.enum(["a"]).catch("a").describe("Mode.")', ""],
		["wrapped as optional", 'z.enum(["a"]).catch("a").optional()', ""],
		["through a named schema", "Mode", 'export const Mode = z.enum(["a"]).catch("a");'],
	])("lets a schema that catches invalid values accept any value, %s", (_form, mode, before) => {
		const cwd = inputProject(
			`{ query: z.object({ mode: ${mode} }) }`,
			'{ query: z.object({ mode: z.enum(["b"]) }) }',
			{ before },
		);

		expect(parameters(cwd)).toMatchObject({ "query mode!": { type: "string", enum: ["b"] } });
	});

	it("lets a caught field inside a named body accept any value", () => {
		const audit =
			'export const Audit = z.object({ mode: z.enum(["a"]).catch("a"), kept: z.string() });';
		expect(
			body(
				inputProject("{ body: Audit }", '{ body: z.object({ mode: z.enum(["b"]) }) }', {
					before: audit,
				}),
			),
		).toEqual({
			type: "object",
			required: ["kept", "mode"],
			properties: { mode: { type: "string", enum: ["b"] }, kept: { type: "string" } },
		});

		// A strict object cannot merge, so its caught fields keep their name and lose their limits.
		expect(
			body(
				inputProject(
					"{ body: Outer }",
					'{ body: z.object({ audit: z.strictObject({ mode: z.enum(["b"]) }) }) }',
					{
						before:
							'export const Audit = z.strictObject({ mode: z.enum(["a"]).catch("a") });\nexport const Outer = z.object({ audit: Audit.describe("Trail.") });',
					},
				),
			),
		).toEqual({
			type: "object",
			required: ["audit"],
			properties: {
				audit: {
					allOf: [
						{
							type: "object",
							properties: { mode: {} },
							additionalProperties: false,
							description: "Trail.",
						},
						{
							type: "object",
							required: ["mode"],
							properties: { mode: { type: "string", enum: ["b"] } },
							additionalProperties: false,
						},
					],
				},
			},
		});
	});

	it("keeps components whole where nothing else constrains their caught fields", () => {
		const nested = Array.from({ length: 24 }, (_, index) =>
			index === 0
				? 'export const N0 = z.strictObject({ mode: z.enum(["a"]).catch("a") });'
				: `export const N${index} = z.strictObject({ a: N${index - 1}, b: N${index - 1} });`,
		).join("\n");

		expect(
			body(inputProject("{ body: N23 }", "{ body: z.object({}) }", { before: nested })),
		).toEqual({
			allOf: [{ $ref: "#/components/schemas/N23" }, { type: "object", properties: {} }],
		});

		// Only the way to the field both declare is written out.
		const overlap = body(
			inputProject(
				"{ body: N2 }",
				'{ body: z.object({ a: z.object({ b: z.object({ mode: z.enum(["b"]) }) }) }) }',
				{ before: nested },
			),
		);
		expect(overlap.allOf[0].properties).toEqual({
			a: {
				type: "object",
				required: ["a", "b"],
				properties: {
					a: { $ref: "#/components/schemas/N0" },
					b: { type: "object", properties: { mode: {} }, additionalProperties: false },
				},
				additionalProperties: false,
			},
			b: { $ref: "#/components/schemas/N1" },
		});
	});

	it("reads each shared union member once", () => {
		const unions = Array.from({ length: 10 }, (_, index) =>
			index === 0
				? 'export const U0 = z.object({ mode: z.enum(["a"]).catch("a") });'
				: `export const U${index} = z.union([${Array.from({ length: 6 }, () => `U${index - 1}`).join(", ")}]);`,
		).join("\n");
		const started = performance.now();

		expect(
			body(
				inputProject("{ body: U9 }", "{ body: z.object({}) }", {
					before: 'import { U9 } from "../schemas/unions.js";\n',
					files: { "src/schemas/unions.ts": `import { z } from "zod";\n${unions}\n` },
				}),
			),
		).toEqual({
			allOf: [{ $ref: "#/components/schemas/U9" }, { type: "object", properties: {} }],
		});
		expect(performance.now() - started).toBeLessThan(5000);
	});

	it("keeps a limit another schema documents with the same text as a caught one", () => {
		// The second and third schemas share no mode, so a request can only leave it out.
		const cwd = inputProject(
			'{ body: z.object({ mode: z.enum(["a"]).catch("a"), id: z.string() }) }',
			'{ body: z.object({ mode: z.enum(["b"]).optional(), id: z.string() }) }',
			{
				files: {
					"src/routes/things/middleware.ts": `import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";

export const strictMode = createMiddleware({
	input: { body: z.object({ mode: z.enum(["a"]).optional(), id: z.string() }) },
	run: ({ next }) => next(),
});
`,
				},
			},
		);

		expect(body(cwd)).toEqual({
			type: "object",
			required: ["id"],
			properties: {
				mode: {
					allOf: [
						{ type: "string", enum: ["a"] },
						{ type: "string", enum: ["b"] },
					],
				},
				id: { type: "string" },
			},
		});
	});

	it("keeps one of two schemas that document the same and accept different values", () => {
		for (const [middleware, route] of [
			["z.coerce.number()", "z.number()"],
			["z.number()", "z.coerce.number()"],
		]) {
			expect(body(inputProject(`{ body: ${middleware} }`, `{ body: ${route} }`))).toEqual({
				type: "number",
			});
			expect(
				body(
					inputProject(
						`{ body: z.object({ size: ${middleware} }) }`,
						`{ body: z.object({ size: ${route}, id: z.string() }) }`,
					),
				),
			).toEqual({
				type: "object",
				required: ["size", "id"],
				properties: { size: { type: "number" }, id: { type: "string" } },
			});
		}
	});

	it("keeps a caught field of an intersection loose", () => {
		for (const location of ["query", "body"])
			expect(
				check(
					inputProject(
						`{ ${location}: z.object({ mode: z.enum(["a"]).catch("a") }).and(z.object({ id: z.string() })) }`,
						`{ ${location}: z.object({ mode: z.enum(["b"]) }) }`,
					),
				),
			).toEqual([]);
	});

	it("lets the caught values of a record accept what another body requires", () => {
		const cwd = inputProject(
			'{ body: z.record(z.string(), z.enum(["a"]).catch("a")) }',
			'{ body: z.object({ mode: z.enum(["b"]) }) }',
		);

		expect(body(cwd)).toEqual({
			allOf: [
				expect.objectContaining({ type: "object", additionalProperties: {} }),
				{
					type: "object",
					required: ["mode"],
					properties: { mode: { type: "string", enum: ["b"] } },
				},
			],
		});
	});

	it.each([
		["text", "z.coerce.number()", "z.string()", "ROUTA_SCHEMA_UNSUPPORTED"],
		["text, optionally", "z.coerce.number().optional()", "z.string()", "ROUTA_SCHEMA_UNSUPPORTED"],
		["text and no coercion", "z.number()", "z.string()", "ROUTA_INPUT_CONFLICT"],
		[
			"another field that conflicts",
			"z.coerce.number(), other: z.number()",
			"z.string(), other: z.string()",
			"ROUTA_INPUT_CONFLICT",
		],
	])("tells a coerced body value beside %s from a conflict", (_case, middleware, route, code) => {
		expect(
			check(
				inputProject(
					`{ body: z.object({ id: ${middleware} }) }`,
					`{ body: z.object({ id: ${route} }) }`,
				),
			).map((item) => item.code),
		).toEqual([code]);
	});

	it("requires nothing from a location that catches invalid values", () => {
		const caught = '{ query: z.object({ tenant: z.string() }).catch({ tenant: "public" }) }';

		for (const cwd of [
			inputProject(caught),
			inputProject("", caught),
			inputProject(caught, "{ query: z.object({}) }"),
		])
			expect(parameters(cwd)).toEqual({
				"path thingId!": { type: "string" },
				"query tenant": { type: "string" },
			});
	});

	it("does not constrain a value by a schema that preprocesses it", () => {
		const cwd = inputProject(
			'{ query: z.object({ mode: z.preprocess((value) => String(value).slice(0, 1), z.enum(["a"])) }) }',
			'{ query: z.object({ mode: z.enum(["asc", "all"]) }) }',
		);

		expect(parameters(cwd)).toMatchObject({
			"query mode!": { type: "string", enum: ["asc", "all"] },
		});
	});

	it("serves a value only the route constrains, and documents it in a body", async () => {
		const cwd = inputProject(
			'{ body: z.object({ mode: z.enum(["a"]).catch("a"), kept: z.string() }) }',
			'{ body: z.object({ mode: z.enum(["b"]) }) }',
		);

		expect(body(cwd)).toEqual({
			type: "object",
			required: ["kept", "mode"],
			properties: { mode: { type: "string", enum: ["b"] }, kept: { type: "string" } },
		});
		expect((await run(["generate"], { cwd })).code).toBe(0);
		const { application } = await createProjectApplication(cwd, cwd, "dev");
		onTestFinished(() => application.dispose());
		const response = await application.fetch(
			new Request("http://localhost/things/one", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode: "b", kept: "x" }),
			}),
		);
		expect(response.status).toBe(204);
	});

	it("keeps a caught schema documented when nothing else constrains the value", () => {
		const cwd = inputProject(
			'{ query: z.object({ mode: z.enum(["a"]).catch("a") }) }',
			'{ query: z.object({ mode: z.enum(["b"]).catch("b"), page: z.string() }) }',
		);

		expect(parameters(cwd)).toMatchObject({
			"query mode": { type: "string", enum: ["a"] },
			"query page!": { type: "string" },
		});
		expect(
			check(
				inputProject('{ body: z.string().catch("") }', "{ body: z.object({ id: z.string() }) }"),
			),
		).toEqual([]);
	});

	it("reads an input set to undefined as no input", () => {
		for (const cwd of [
			inputProject("undefined", "undefined"),
			inputProject("absent", "", { before: "const absent = undefined;" }),
		])
			expect(Object.keys(parameters(cwd))).toEqual(["path thingId!"]);
	});

	it("reports a middleware input Routa cannot read, at the middleware", () => {
		for (const [input, before] of [
			["build()", "const build = () => ({ query: z.object({ page: z.string() }) });"],
			["{ ...shared }", "const shared = { query: z.object({ page: z.string() }) };"],
		] as const) {
			expect(check(inputProject(input, "", { before }))).toEqual([
				{
					code: "ROUTA_SCHEMA_UNSUPPORTED",
					file: "src/routes/middleware.ts",
					message: expect.stringContaining("input needs static"),
				},
			]);
		}
	});

	it("documents an authorization guard's input", () => {
		const cwd = project({
			"src/routa.ts": `import { bearer, createRouta } from "@routa-ts/core";
import { z } from "zod";

export default createRouta({
	authentication: {
		principal: z.object({ id: z.string(), type: z.literal("user") }),
		schemes: { userToken: bearer({ authenticate: () => ({ type: "rejected" }) }) },
	},
});
`,
			"src/routes/reports/route.ts": `import { createAuthorizationMiddleware, createRoute, createRouteRoot, requireAuth } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/reports")({
	get: createRoute({
		middleware: [
			requireAuth(),
			createAuthorizationMiddleware({
				input: { query: z.object({ account: z.string() }) },
				check: ({ input }) => input.query.account === "one",
			}),
		],
		responses: { ok: { status: 204 } },
		run: () => ({ type: "ok" }),
	}),
});
`,
		});

		expect(check(cwd)).toEqual([]);
		expect((generateOpenApi(cwd) as any).paths["/reports"].get.parameters).toEqual([
			{ name: "account", in: "query", required: true, schema: { type: "string" } },
		]);
	});
});
