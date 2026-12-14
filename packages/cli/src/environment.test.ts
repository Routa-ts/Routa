import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vite-plus/test";
import { configValidator, project } from "../test/project.js";
import { run } from "./index.js";

it("infers the awaited environment without evaluating the configuration", async () => {
	const cwd = project({
		"src/routa.ts": `import { createRouta } from "@routa-ts/core";
throw new Error("fake-secret");
export default createRouta({ env: async () => ({ mode: "dev" as const, nested: { n: 1 }, ...({} as { label?: string }) }) });`,
		"src/routes/time/route.ts": `import { createRouteRoot, createRoute, createMiddleware } from "@routa-ts/core";
import { z } from "zod";
const middleware = createMiddleware({ run: ({ctx,next}) => {
 const mode: "dev" = ctx.env.mode;
 ctx.env.nested.n++;
 return next();
}});
export default createRouteRoot("/time")({ get: createRoute({
 middleware: [middleware],
 responses: { ok: { status: 200, schema: z.string() } },
 run: ({ctx}) => {
 // @ts-expect-error readonly
 ctx.env.mode = "dev";
 // @ts-expect-error unknown key
 void ctx.env.missing;
 // @ts-expect-error optional
 const label: string = ctx.env.label;
 return { type: "ok", data: ctx.env.mode };
 }
}) });`,
	});
	const check = await run(["check"], { cwd });
	expect(check.code, JSON.stringify(check)).toBe(0);
	const read = () => readFileSync(join(cwd, ".routa/routes.gen.ts"), "utf8");
	const first = read();
	expect(first).not.toContain("fake-secret");
	expect((await run(["generate"], { cwd })).code).toBe(0);
	expect(read()).toBe(first);
});

it("diagnoses hidden and widened environments while allowing runtime tuning", () => {
	const check = configValidator();
	const codes = (source: string) =>
		check(`import { createRouta, type RoutaConfig } from "@routa-ts/core";
 const loadEnv = () => ({ count:1 });
 const overrides = (): { env?: () => {label:string} } => ({env:()=>({label:"production"})});
 ${source}`).diagnostics.map((d) => d.code);
	for (const source of [
		"export default createRouta({ ...overrides() })",
		"declare const on:boolean; export default createRouta({env:on ? loadEnv : undefined})",
		"export default createRouta({ env: loadEnv, ...overrides() })",
		"const config: {port:number} = {port:3000,...{env:loadEnv}}; export default createRouta(config)",
		"function makeConfig(){ return {env:loadEnv} } export default makeConfig()",
		"const config: RoutaConfig = {env: loadEnv}; export default createRouta(config)",
	])
		expect(codes(source), source).toContain("ROUTA_ENV_CONFIG_UNRESOLVED");
	for (const source of [
		"const config = {port:3000,...{env:loadEnv}} satisfies RoutaConfig; export default createRouta(config)",
		"export default createRouta({ ...overrides(), env: loadEnv })",
		"function tuning(){return {port:3000}}; export default createRouta({ env: loadEnv, ...tuning() })",
	])
		expect(codes(source)).not.toContain("ROUTA_ENV_CONFIG_UNRESOLVED");
});

it("explains how to narrow a spread when there is no environment loader", () => {
	const check = configValidator();
	const source = (tuning: string) => `import {createRouta, type RoutaConfig} from "@routa-ts/core";
 ${tuning}
 export default createRouta({...tuning()});`;
	const diagnostic = (tuning: string) =>
		check(source(tuning)).diagnostics.find((d) => d.code === "ROUTA_ENV_CONFIG_UNRESOLVED");
	expect(
		diagnostic("function tuning(): RoutaConfig { return {port:3000}; }")?.suggestion,
	).toContain("narrow");
	expect(
		diagnostic("function tuning() { return {port:3000} satisfies RoutaConfig; }"),
	).toBeUndefined();
});

it("explains why moving env after a broad spread still leaves correlation unresolved", () => {
	const check = configValidator();
	const source = (tuning: string, members: string) =>
		check(`import { createRouta, type RoutaConfig } from "@routa-ts/core";
		const loadEnv = () => ({ region: "local" });
		${tuning}
		export default createRouta({ ${members} });`).diagnostics;
	const broad = "function tuning(): RoutaConfig { return { port: 3000 }; }";
	const diagnostic = source(broad, "env: loadEnv, ...tuning()").find(
		(d) => d.code === "ROUTA_ENV_CONFIG_UNRESOLVED",
	);
	expect(diagnostic?.suggestion).toContain("correlation");
	expect(source(broad, "...tuning(), env: loadEnv").map((d) => d.code)).toEqual([
		"ROUTA_CORRELATION_CONFIG_UNRESOLVED",
	]);
	expect(
		source(
			"function tuning() { return { port: 3000 } satisfies RoutaConfig; }",
			"...tuning(), env: loadEnv",
		),
	).toEqual([]);
});
