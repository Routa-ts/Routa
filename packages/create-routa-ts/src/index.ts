#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { emitKeypressEvents } from "node:readline";
import { createInterface } from "node:readline/promises";
import { createProject } from "./create-project.js";
import { createUi, shouldUseColor, type Ui } from "./ui.js";

export { createProject } from "./create-project.js";
export { createUi, shouldUseColor, type Ui } from "./ui.js";

type CreateConfig = {
	targetDir: string;
	openApi: boolean;
	git: boolean;
	install: boolean;
	interactive: boolean;
	prompted: boolean;
	yes: boolean;
	cwd: string;
	packageManager: PackageManager;
	/** The npm, pnpm, Yarn, or Bun workspace the new project joins, when there is one. */
	workspaceRoot: string | undefined;
};

type PackageManager = "bun" | "npm" | "pnpm" | "yarn";

class UserCancelledError extends Error {
	constructor() {
		super("Creation cancelled.");
	}
}

/**
 * Prepends the create subcommand to an argument list.
 *
 * @param argv - The original command-line arguments
 * @returns The arguments with `"create"` inserted at the beginning
 */
export function createCommandArgs(argv: readonly string[]): string[] {
	return ["create", ...argv];
}

const options = [
	["--yes, -y", "Skip the final confirmation prompt"],
	["--openapi, --no-openapi", "Include or omit the starter OpenAPI document (default: include)"],
	["--git, --no-git", "Initialize or skip a git repository (default: when interactive)"],
	["--install, --no-install", "Run or skip dependency installation (default: when interactive)"],
	["--help, -h", "Print this help and create nothing"],
] as const;

const knownFlags = new Set(options.flatMap(([flags]) => flags.split(", ")));

function usage(command: string): string {
	const width = Math.max(...options.map(([flags]) => flags.length));

	return [
		`Usage: ${command} [dir] [options]`,
		"",
		"Creates a new Routa app in dir (default: routa-app).",
		"",
		"Options:",
		...options.map(([flags, effect]) => `  ${flags.padEnd(width)}  ${effect}`),
		"",
	].join("\n");
}

/**
 * Prints usage for `--help` or `-h`, or reports the first unknown option, before anything is
 * written.
 *
 * @returns The exit code when the arguments end the command, or `undefined` to continue
 */
function helpOrUnknownOption(argv: readonly string[], command: string, ui: Ui): number | undefined {
	if (argv.includes("--help") || argv.includes("-h")) {
		process.stdout.write(usage(command));
		return 0;
	}

	const unknown = argv.find((item) => item.startsWith("-") && !knownFlags.has(item));

	if (unknown) {
		process.stderr.write(
			`${ui.error("Error:")} Unknown option "${unknown}". Run ${command} --help for the options.\n`,
		);
		return 1;
	}

	return undefined;
}

/**
 * Creates a new Routa app from the provided command-line arguments.
 *
 * @param argv - Command-line arguments to parse
 * @param cwd - Current working directory used to resolve paths
 * @param command - The command name usage output shows
 * @returns `0` on success, cancellation, or `--help`; `1` for an unknown option or when project
 * creation, git init, or install fails
 */
export async function runCreate(
	argv = process.argv.slice(2),
	cwd = process.cwd(),
	command = "create-routa-ts",
): Promise<number> {
	const ui = createUi(shouldUseColor());
	const handled = helpOrUnknownOption(argv, command, ui);

	if (handled !== undefined) {
		return handled;
	}

	try {
		const config = await resolveCreateConfig(argv, cwd);

		printSummary(config, ui);

		if (
			config.interactive
			&& config.prompted
			&& !config.yes
			&& !(await confirm("Continue with these settings?", true))
		) {
			process.stdout.write(`${ui.muted("Creation cancelled.")}\n`);
			return 0;
		}

		const result = createProject(config.targetDir, cwd, {
			openApi: config.openApi,
			routaVersion: resolveRoutaVersion(config.cwd, config.targetDir),
			// The workspace root owns its linker, Node version, and editor settings.
			yarnNodeModules: !config.workspaceRoot && usesYarnBerry(),
			workspacePackage: config.workspaceRoot !== undefined,
		});

		let postCreateFailed = false;

		if (config.git) {
			const git = spawnSync("git", ["init"], {
				cwd: result.projectDir,
				encoding: "utf8",
			});

			if (git.status === 0) {
				process.stdout.write(`${ui.success("Initialized git repository.")}\n`);
			} else {
				postCreateFailed = true;
				process.stderr.write(`${ui.error("git init failed.")} ${git.stderr ?? ""}\n`);
			}
		}

		if (config.install) {
			const install = spawnSync(config.packageManager, ["install"], {
				cwd: config.workspaceRoot ?? result.projectDir,
				encoding: "utf8",
				stdio: "inherit",
			});

			if (install.status !== 0) {
				postCreateFailed = true;
				process.stderr.write(
					`${ui.error(`Command "${config.packageManager} install" did not run successfully.`)} Please run this manually in your project.\n`,
				);
			}
		}

		process.stdout.write(
			`\n${ui.success(`Your Routa app is ready in '${config.targetDir}'.`)}\n\n`,
		);
		const workspace = config.workspaceRoot;
		const commandDir = workspace ? relative(cwd, workspace) : config.targetDir;
		process.stdout.write(
			`Use the following commands${workspace ? " from the workspace root" : ""} to start your app:\n`,
		);

		if (commandDir !== "") {
			process.stdout.write(`${ui.command(`cd ${commandDir}`)}\n`);
		}

		if (!config.install) {
			process.stdout.write(`${ui.command(`${config.packageManager} install`)}\n`);
		}

		process.stdout.write(
			`${ui.command(
				workspace
					? workspaceRun(config.packageManager, workspace, result.projectDir, "dev")
					: packageManagerRun(config.packageManager, "dev"),
			)}\n`,
		);
		return postCreateFailed ? 1 : 0;
	} catch (error) {
		if (error instanceof UserCancelledError) {
			process.stdout.write(`${ui.muted("Creation cancelled.")}\n`);
			return 0;
		}

		process.stderr.write(
			`${ui.error("Error:")} ${error instanceof Error ? error.message : String(error)}\n`,
		);
		return 1;
	}
}

/**
 * Resolves the Routa package version for a new project.
 *
 * @param cwd - The current working directory used to locate a pnpm workspace
 * @param targetDir - The target project directory
 * @returns `"workspace:*"` for example projects in matching workspaces, `"latest"` otherwise
 */
export function resolveRoutaVersion(cwd: string, targetDir: string): "latest" | "workspace:*" {
	const workspaceRoot = findWorkspaceRoot(cwd);

	if (!workspaceRoot) {
		return "latest";
	}

	const workspaceConfig = readFileSync(join(workspaceRoot, "pnpm-workspace.yaml"), "utf8");
	const projectPath = resolve(cwd, targetDir);
	const projectRelativePath = relative(workspaceRoot, projectPath).split(sep).join("/");

	if (workspaceConfig.includes("examples/*") && projectRelativePath.startsWith("examples/")) {
		return "workspace:*";
	}

	return "latest";
}

/**
 * Finds the nearest pnpm workspace root for a directory.
 *
 * @param cwd - The directory to start searching from
 * @returns The path to the first directory containing `pnpm-workspace.yaml`, or `undefined` if none is found
 */
function findWorkspaceRoot(cwd: string): string | undefined {
	let current = resolve(cwd);

	while (true) {
		if (existsSync(join(current, "pnpm-workspace.yaml"))) {
			return current;
		}

		const parent = dirname(current);

		if (parent === current) {
			return undefined;
		}

		current = parent;
	}
}

/**
 * Resolves project creation settings from command-line arguments and prompts.
 *
 * @param argv - Command-line arguments after the command name
 * @param cwd - Current working directory
 * @returns The resolved creation configuration
 */
async function resolveCreateConfig(argv: readonly string[], cwd: string): Promise<CreateConfig> {
	const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
	const targetArg = argv.find((item) => !item.startsWith("-"));
	let targetDir = targetArg ?? "routa-app";
	let prompted = false;

	if (interactive && !targetArg) {
		const answer = await question("Project name (leave empty to use routa-app)");
		prompted = true;
		targetDir = answer.trim() || targetDir;
	}
	const openApi = await flagOrPrompt(
		argv,
		"--openapi",
		"--no-openapi",
		"Include a starter OpenAPI file?",
		true,
	);
	const workspaceRoot = packageWorkspaceRoot(resolve(cwd, targetDir));
	const git = await flagOrPrompt(
		argv,
		"--git",
		"--no-git",
		"Initialize a new git repository?",
		// A workspace package lives in the workspace's repository.
		interactive && !workspaceRoot,
	);
	const install = await flagOrPrompt(
		argv,
		"--install",
		"--no-install",
		"Install dependencies?",
		interactive,
	);
	prompted = prompted || openApi.prompted || git.prompted || install.prompted;

	return {
		targetDir,
		openApi: openApi.value,
		git: git.value,
		install: install.value,
		interactive,
		prompted,
		yes: argv.includes("--yes") || argv.includes("-y"),
		cwd,
		packageManager: detectPackageManager(),
		workspaceRoot,
	};
}

/**
 * Detects the package manager that invoked the scaffolder without storing that choice in the project.
 *
 * @returns A supported package manager, defaulting to npm for direct execution.
 */
function detectPackageManager(): PackageManager {
	const userAgent = process.env.npm_config_user_agent ?? "";

	if (userAgent.startsWith("pnpm/")) {
		return "pnpm";
	}

	if (userAgent.startsWith("yarn/")) {
		return "yarn";
	}

	if (userAgent.startsWith("bun/")) {
		return "bun";
	}

	return "npm";
}

/**
 * Reports whether Yarn 2 or later invoked the scaffolder. Those versions default to Plug'n'Play.
 */
function usesYarnBerry(): boolean {
	const major = /^yarn\/(\d+)\./.exec(process.env.npm_config_user_agent ?? "")?.[1];

	return major !== undefined && Number(major) >= 2;
}

/**
 * Finds the npm, pnpm, Yarn, or Bun workspace that lists a new project: the nearest directory
 * above it with `pnpm-workspace.yaml` or a `package.json` that declares `workspaces`, when its
 * package patterns include the project's folder. Otherwise the project is standalone, because
 * installing from that root would not install it.
 */
function packageWorkspaceRoot(projectDir: string): string | undefined {
	for (let current = dirname(projectDir); ; current = dirname(current)) {
		const patterns = workspacePatterns(current);

		if (patterns) {
			return listsFolder(patterns, relative(current, projectDir).split(sep).join("/"))
				? current
				: undefined;
		}

		if (dirname(current) === current) {
			return undefined;
		}
	}
}

/** The package patterns a directory's workspace declares, or `undefined` when it declares none. */
function workspacePatterns(directory: string): string[] | undefined {
	const pnpm = join(directory, "pnpm-workspace.yaml");

	if (existsSync(pnpm)) {
		return pnpmPackagePatterns(readFileSync(pnpm, "utf8"));
	}

	try {
		const { workspaces } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as {
			workspaces?: string[] | { packages?: string[] };
		};
		return Array.isArray(workspaces) ? workspaces : workspaces?.packages;
	} catch {
		return undefined;
	}
}

/**
 * Reads the `packages` list of a `pnpm-workspace.yaml`, in block style (`- apps/*` lines up to
 * the next top-level key) or flow style (`[apps/*, 'libs/*']`, over one or more lines).
 */
function pnpmPackagePatterns(yaml: string): string[] {
	const lines = yaml.split(/\r?\n/);
	const start = lines.findIndex((line) => /^packages:(\s|$)/.test(line));

	if (start < 0) {
		return [];
	}

	const value = (lines[start] ?? "").slice("packages:".length).trimStart();

	if (value.startsWith("[")) {
		return yamlItems([value.slice(1), ...lines.slice(start + 1)].join("\n"), "]");
	}

	// Entries may sit at the key's own indentation (`- apps/*` at column 0); the list ends at the
	// next top-level key.
	const body = lines.slice(start + 1);
	const end = body.findIndex((line) => /^[^\s#-]/.test(line));

	return (end < 0 ? body : body.slice(0, end)).flatMap((line) => {
		const item = /^\s*-\s+(.*)$/.exec(line);
		return item?.[1] ? yamlItems(item[1], "") : [];
	});
}

/**
 * Reads comma-separated YAML scalars up to `close`, or to the end when `close` is empty,
 * following YAML's rules: a quote opens only at the start of an item, `''` inside single quotes
 * is one apostrophe, `\"` and `\\` escape inside double quotes, and a `#` after whitespace,
 * outside quotes, starts a comment that runs to the end of the line.
 */
function yamlItems(text: string, close: string): string[] {
	const items: string[] = [];
	let item = "";
	let quote = "";
	let comment = false;

	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? "";

		if (comment) {
			comment = char !== "\n";
		} else if (quote === "'") {
			if (char === "'" && text[index + 1] === "'") {
				item += "'";
				index++;
			} else if (char === "'") {
				quote = "";
			} else {
				item += char;
			}
		} else if (quote === '"') {
			if (char === "\\") {
				const [decoded, length] = yamlEscape(text, index + 1);
				item += decoded;
				index += length;
			} else if (char === '"') {
				quote = "";
			} else {
				item += char;
			}
		} else if ((char === "'" || char === '"') && item.trim() === "") {
			quote = char;
		} else if (char === "#" && (item === "" || /\s$/.test(item))) {
			comment = true;
		} else if (close !== "" && (char === "," || char === close)) {
			items.push(item.trim());
			item = "";

			if (char === close) {
				return items.filter((pattern) => pattern !== "");
			}
		} else {
			item += char;
		}
	}

	return [...items, item.trim()].filter((pattern) => pattern !== "");
}

/**
 * Decodes the YAML double-quoted escape that starts at `text[start]`, just after its backslash.
 *
 * @returns The decoded text and how many characters the escape used
 */
function yamlEscape(text: string, start: number): [string, number] {
	const code = text[start] ?? "";
	const hexLength = { x: 2, u: 4, U: 8 }[code];

	if (hexLength !== undefined) {
		const hex = text.slice(start + 1, start + 1 + hexLength);
		return [String.fromCodePoint(Number.parseInt(hex, 16) || 0), 1 + hexLength];
	}

	const named: Record<string, string> = { "0": "\0", t: "\t", n: "\n", r: "\r", " ": " " };
	return [named[code] ?? code, 1];
}

/** Whether workspace patterns, with `!` exclusions, include a folder relative to the root. */
function listsFolder(patterns: readonly string[], folder: string): boolean {
	const matches = (pattern: string) =>
		new RegExp(
			`^${pattern
				.replace(/^\.\//, "")
				.replace(/\/$/, "")
				.split("**")
				.map((part) =>
					part
						.split("*")
						.map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
						.join("[^/]*"),
				)
				.join(".*")}$`,
		).test(folder);

	return (
		patterns.some((pattern) => !pattern.startsWith("!") && matches(pattern))
		&& !patterns.some((pattern) => pattern.startsWith("!") && matches(pattern.slice(1)))
	);
}

/**
 * Formats a command that runs a workspace package's script from the workspace root.
 */
function workspaceRun(
	packageManager: PackageManager,
	workspaceRoot: string,
	projectDir: string,
	script: string,
): string {
	const name = basename(projectDir);

	switch (packageManager) {
		case "npm":
			return `npm run ${script} -w ${relative(workspaceRoot, projectDir).split(sep).join("/")}`;
		case "pnpm":
			return `pnpm --filter ${name} ${script}`;
		case "yarn":
			return `yarn workspace ${name} ${script}`;
		case "bun":
			return `bun run --filter ${name} ${script}`;
	}
}

/**
 * Formats a script command for a package manager's conventional syntax.
 *
 * @param packageManager - The detected package manager.
 * @param script - The package script to run.
 * @returns The command users can copy from creation output.
 */
function packageManagerRun(packageManager: PackageManager, script: string): string {
	return packageManager === "npm" || packageManager === "bun"
		? `${packageManager} run ${script}`
		: `${packageManager} ${script}`;
}

/**
 * Resolves a boolean option from CLI flags or an interactive prompt.
 *
 * @param argv - The command-line arguments to inspect.
 * @param enabledFlag - The flag that enables the option.
 * @param disabledFlag - The flag that disables the option.
 * @param label - The prompt text shown when asking the user.
 * @param defaultValue - The value used when prompting is unavailable.
 * @returns The resolved boolean option value.
 */
async function flagOrPrompt(
	argv: readonly string[],
	enabledFlag: string,
	disabledFlag: string,
	label: string,
	defaultValue: boolean,
): Promise<{ value: boolean; prompted: boolean }> {
	if (argv.includes(enabledFlag)) {
		return { value: true, prompted: false };
	}

	if (argv.includes(disabledFlag)) {
		return { value: false, prompted: false };
	}

	if (!process.stdin.isTTY || !process.stdout.isTTY) {
		return { value: defaultValue, prompted: false };
	}

	return { value: await confirm(label, defaultValue), prompted: true };
}

/**
 * Prompts for a line of user input.
 *
 * @param label - The prompt text to display
 * @returns The text entered by the user
 */
async function question(label: string): Promise<string> {
	const prompt = createInterface({
		input: process.stdin,
		output: process.stdout,
	});

	try {
		return await prompt.question(`${label}\n> `);
	} finally {
		prompt.close();
	}
}

/**
 * Prompts for a yes-or-no response using an arrow-key selector.
 *
 * @param label - The prompt text shown to the user
 * @param defaultValue - The selected value shown before user input
 * @returns `true` if the user selects yes, `false` otherwise
 */
async function confirm(label: string, defaultValue: boolean): Promise<boolean> {
	let selected = defaultValue;
	const input = process.stdin;
	const output = process.stdout;
	const rawMode = input.isRaw;
	const color = shouldUseColor();

	emitKeypressEvents(input);
	output.write(`${label}\n`);
	renderBooleanSelect(selected, color);

	if (typeof input.setRawMode === "function") {
		input.setRawMode(true);
	}

	input.resume();

	return await new Promise<boolean>((resolve, reject) => {
		const cleanup = () => {
			input.off("keypress", onKeypress);

			if (typeof input.setRawMode === "function") {
				input.setRawMode(rawMode ?? false);
			}

			input.pause();
			output.write("\n");
		};
		const finish = (value: boolean) => {
			cleanup();
			resolve(value);
		};
		const onKeypress = (_value: string, key?: { name?: string; ctrl?: boolean }) => {
			if ((key?.ctrl && key.name === "c") || key?.name === "escape") {
				cleanup();
				reject(new UserCancelledError());
				return;
			}

			if (key?.name === "left" || key?.name === "up") {
				selected = true;
				rerenderBooleanSelect(selected, color);
				return;
			}

			if (key?.name === "right" || key?.name === "down") {
				selected = false;
				rerenderBooleanSelect(selected, color);
				return;
			}

			if (key?.name === "tab") {
				selected = !selected;
				rerenderBooleanSelect(selected, color);
				return;
			}

			if (key?.name === "y") {
				finish(true);
				return;
			}

			if (key?.name === "n") {
				finish(false);
				return;
			}

			if (key?.name === "return" || key?.name === "enter") {
				finish(selected);
			}
		};

		input.on("keypress", onKeypress);
	});
}

function renderBooleanSelect(selected: boolean, color: boolean): void {
	process.stdout.write(`  ${choice("Yes", selected, color)} / ${choice("No", !selected, color)}`);
}

function rerenderBooleanSelect(selected: boolean, color: boolean): void {
	process.stdout.write("\r\u001b[2K");
	renderBooleanSelect(selected, color);
}

function choice(label: string, selected: boolean, color: boolean): string {
	const marker = selected ? "●" : "○";
	const value = `${marker} ${label}`;

	if (!color) {
		return value;
	}

	return selected ? `\u001b[92m${value}\u001b[0m` : `\u001b[2m${value}\u001b[0m`;
}

/**
 * Prints a summary of the project configuration.
 *
 * @param config - The resolved project creation settings
 */
function printSummary(config: CreateConfig, ui: Ui): void {
	process.stdout.write(`${ui.heading("Let's configure your Routa API")}\n\n`);
	process.stdout.write(`${ui.muted("About to create:")}\n\n`);
	process.stdout.write(`  Project:         ${config.targetDir}\n`);
	process.stdout.write(`  Location:        ${config.cwd}/${config.targetDir}\n`);
	process.stdout.write(`  Package manager: ${config.packageManager} (detected)\n`);
	process.stdout.write("  Toolchain:       TypeScript, Oxlint, Oxfmt\n");
	process.stdout.write(`  OpenAPI starter: ${config.openApi ? "yes" : "no"}\n`);
	process.stdout.write(`  Initialize git:  ${config.git ? "yes" : "no"}\n`);
	process.stdout.write(`  Install deps:    ${config.install ? "yes" : "no"}\n\n`);
}
