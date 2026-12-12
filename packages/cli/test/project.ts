import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, onTestFinished } from "vite-plus/test";
import { validateProject } from "../src/project.js";
import { createSourceFileParser } from "../src/typescript.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const root = mkdtempSync(join(tmpdir(), "routa-projects-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function writeProject(files: Record<string, string>): string {
	const cwd = mkdtempSync(join(root, "project-"));
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(dirname(join(cwd, file)), { recursive: true });
		writeFileSync(join(cwd, file), content);
	}
	return cwd;
}

/** A minimal source tree for static analysis, with no installed dependencies. */
export function sourceProject(files: Record<string, string>): string {
	return writeProject({
		"package.json": JSON.stringify({ type: "module" }),
		"tsconfig.json": "{}",
		"src/routa.ts":
			'import { createRouta } from "@routa-ts/core";\n\nexport default createRouta({});\n',
		".routa/.keep": "",
		...files,
	});
}

/** A Routa project whose TypeScript resolves `@routa-ts/core` to this checkout's source. */
export function project(files: Record<string, string>): string {
	const cwd = writeProject({
		"package.json": JSON.stringify({ type: "module" }),
		"tsconfig.json": JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "NodeNext",
				moduleResolution: "NodeNext",
				strict: true,
				skipLibCheck: true,
				noEmit: true,
				paths: {
					"@routa-ts/core": [join(repoRoot, "packages/core/src/index.ts")],
					"@routa-ts/core/hono": [join(repoRoot, "packages/core/src/hono.ts")],
					"@routa-ts/core/testing": [join(repoRoot, "packages/core/src/testing.ts")],
					zod: [join(repoRoot, "packages/core/node_modules/zod/index.d.ts")],
				},
			},
			include: ["src/**/*.ts", "test/**/*.ts", ".routa/**/*.ts"],
		}),
		...files,
	});

	mkdirSync(join(cwd, "node_modules/@routa-ts"), { recursive: true });
	symlinkSync(join(repoRoot, "packages/core"), join(cwd, "node_modules/@routa-ts/core"), "dir");
	symlinkSync(
		join(repoRoot, "packages/core/node_modules/zod"),
		join(cwd, "node_modules/zod"),
		"dir",
	);
	return cwd;
}

/** Reuse a parser within one table, with a distinct project and source paths for each case. */
export function configValidator(files: Record<string, string> = {}) {
	const parser = createSourceFileParser(root);
	onTestFinished(() => parser.close());

	return (source: string) => {
		const cwd = project({ ...files, "src/routa.ts": source });
		return validateProject(cwd, { write: false }, parser);
	};
}

export function configDiagnostics(files: Record<string, string> = {}) {
	const validate = configValidator(files);
	return (source: string) =>
		validate(source).diagnostics.map(({ code, message }) => ({ code, message }));
}
