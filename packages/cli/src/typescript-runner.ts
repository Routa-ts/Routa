import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { formatDiagnostics } from "./project.js";

const require = createRequire(import.meta.url);
const bundledTsc = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");

export type TypeScriptResult = {
	code: number;
	/** Set when TypeScript could not run in this project, so the output explains why instead. */
	notRun?: true;
	stdout?: string | undefined;
	stderr?: string | undefined;
};

/**
 * Runs a project's local TypeScript compiler, then Routa's bundled compiler as a portable fallback.
 */
export function runTypeScript(cwd: string, args: string[]): TypeScriptResult {
	if (!existsSync(join(cwd, "tsconfig.json"))) {
		return { code: 0 };
	}

	const plugAndPlay = plugAndPlayFile(cwd);

	if (plugAndPlay) {
		return {
			code: 1,
			notRun: true,
			stderr: `${formatDiagnostics([
				{
					code: "ROUTA_PNP_UNSUPPORTED",
					severity: "error",
					file: relative(cwd, plugAndPlay),
					message:
						"Routa does not support Plug'n'Play installs. TypeScript 7 resolves packages only from node_modules.",
					suggestion:
						"With Yarn, set nodeLinker: node-modules in .yarnrc.yml. With pnpm, remove node-linker=pnp. Then reinstall.",
				},
			])}\n`,
		};
	}

	const localTsc = join(cwd, "node_modules", ".bin", "tsc");
	const result = existsSync(localTsc)
		? spawnSync(localTsc, args, {
				cwd,
				encoding: "utf8",
				shell: process.platform === "win32",
			})
		: spawnSync(process.execPath, [bundledTsc, ...args], {
				cwd,
				encoding: "utf8",
			});

	return {
		code: result.status ?? 1,
		stdout: result.stdout,
		stderr: result.stderr || result.error?.message,
	};
}

/**
 * The Plug'n'Play loader that owns the project: one at the project or above it, found before any
 * directory with its own node_modules. A project with its own install below an unrelated
 * Plug'n'Play workspace is not one of its members.
 */
function plugAndPlayFile(cwd: string): string | undefined {
	for (let directory = cwd; ; directory = dirname(directory)) {
		const file = join(directory, ".pnp.cjs");

		if (existsSync(file)) {
			return file;
		}

		if (existsSync(join(directory, "node_modules")) || dirname(directory) === directory) {
			return undefined;
		}
	}
}
