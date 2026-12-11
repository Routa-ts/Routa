import { existsSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { Diagnostic, ProjectModel } from "../project.js";

/**
 * Verifies that the required Routa project files and directories exist.
 *
 * @returns Diagnostics for each missing required project item.
 */
export function projectStructureDiagnostics({ cwd }: ProjectModel): Diagnostic[] {
	const required = [
		{ path: "package.json", message: "Missing package.json." },
		{ path: "tsconfig.json", message: "Missing tsconfig.json." },
		{ path: "src", message: "Missing src/ directory." },
		{ path: "src/routa.ts", message: "Missing src/routa.ts." },
	];
	const missing = required.filter((item) => !existsSync(join(cwd, item.path)));

	if (missing.length === 0) {
		return [];
	}

	const projects = routaProjectsBelow(cwd);
	const suggestion =
		projects.length > 0
			? `Run this command in the Routa project at ${projects.join(", ")}, or through your package manager's workspace filter.`
			: `Create a project with ${createCommand()}, or run this command at the project root.`;

	return missing.map((item) => ({
		code: "ROUTA_PROJECT_REQUIRED",
		severity: "error" as const,
		message: `${item.message} Routa commands must run inside a TypeScript Routa project.`,
		file: item.path,
		suggestion,
	}));
}

/**
 * Lists the Routa projects up to three directories below `cwd`, such as `services/api` in a
 * workspace, by their `src/routa.ts`. Dependencies and dot directories are skipped.
 */
function routaProjectsBelow(cwd: string): string[] {
	const found: string[] = [];
	const visit = (directory: string, depth: number) => {
		if (depth > 3) {
			return;
		}

		for (const entry of safeEntries(directory)) {
			if (!entry.isDirectory() || entry.name === "node_modules" || entry.name.startsWith(".")) {
				continue;
			}

			const child = join(directory, entry.name);

			if (existsSync(join(child, "src/routa.ts"))) {
				found.push(relative(cwd, child).split(sep).join("/"));
			} else {
				visit(child, depth + 1);
			}
		}
	};
	visit(cwd, 1);
	return found.sort();
}

function safeEntries(directory: string) {
	try {
		return readdirSync(directory, { withFileTypes: true });
	} catch {
		return [];
	}
}

/**
 * The create command for the package manager that ran Routa, read from its user agent, or pnpm's
 * when no package manager ran it.
 */
function createCommand(): string {
	const agent = process.env.npm_config_user_agent ?? "";

	for (const manager of ["pnpm", "yarn", "bun", "npm"]) {
		if (agent.startsWith(`${manager}/`)) {
			return manager === "npm" || manager === "pnpm"
				? `${manager} create routa-ts@latest`
				: `${manager} create routa-ts`;
		}
	}

	return "pnpm create routa-ts@latest";
}
