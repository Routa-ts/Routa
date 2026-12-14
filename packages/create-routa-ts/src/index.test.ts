import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createProject } from "./create-project.js";
import {
	createCommandArgs,
	createUi,
	resolveRoutaVersion,
	runCreate,
	shouldUseColor,
} from "./index.js";

const { spawnSyncMock } = vi.hoisted(() => ({
	spawnSyncMock: vi.fn<(...args: unknown[]) => { status: number | null; stderr?: string }>(),
}));

vi.mock("node:child_process", () => ({
	spawnSync: spawnSyncMock,
}));

describe("create-routa-ts", () => {
	afterEach(() => {
		spawnSyncMock.mockReset();
		vi.unstubAllEnvs();
	});

	it("forwards pnpm create args to routa create", () => {
		expect(createCommandArgs(["my-api"])).toEqual(["create", "my-api"]);
	});

	it("creates a Hono-backed Routa starter app", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-"));
		const result = createProject("my-api", cwd);

		expect(result.files).toContain(".gitignore");
		expect(result.files).toContain(".nvmrc");
		expect(result.files).toContain(".vscode/settings.json");
		expect(result.files).toContain("README.md");
		expect(result.files).toContain(".oxlintrc.json");
		expect(result.files).toContain(".oxfmtrc.json");
		expect(result.files).not.toContain("biome.json");
		expect(result.files).toContain("package.json");
		expect(result.files).toContain("src/routa.ts");
		expect(result.files).toContain("src/routes/status/route.test.ts");
		expect(result.files).toContain("tsconfig.json");
		expect(result.files).toContain("tsconfig.build.json");
		expect(result.files).toContain(".routa/manifest.json");
		expect(result.files).toContain(".routa/openapi-baseline.json");
		expect(result.files).toContain(".routa/routes.gen.ts");
		expect(result.files).toContain(".routa/testing.gen.ts");
		expect(existsSync(join(cwd, "my-api/src/index.ts"))).toBe(false);
		expect(existsSync(join(cwd, "my-api/src/routes/status/route.ts"))).toBe(true);
		expect(existsSync(join(cwd, "my-api/openapi.yaml"))).toBe(true);
		expect(existsSync(join(cwd, "my-api/.routa/manifest.json"))).toBe(true);
		expect(readFileSync(join(cwd, "my-api/.routa/manifest.json"), "utf8")).toContain(
			"src/routes/status/route.ts",
		);
		expect(readFileSync(join(cwd, "my-api/.routa/openapi-baseline.json"), "utf8")).toContain(
			'"operationId": "getStatus"',
		);
		// Routa sends x-request-id on every response, so the baseline documents it as generated
		// OpenAPI does, and the new project's first openapi check reports no drift.
		const baseline = JSON.parse(
			readFileSync(join(cwd, "my-api/.routa/openapi-baseline.json"), "utf8"),
		) as { paths: Record<string, Record<string, { responses: Record<string, any> }>> };
		expect(baseline.paths["/status"]?.get?.responses["200"].headers).toEqual({
			"x-request-id": {
				required: true,
				description: "The request identity Routa generated for this request.",
				schema: { type: "string", format: "uuid" },
			},
		});
		expect(readFileSync(join(cwd, "my-api/.routa/routes.gen.ts"), "utf8")).toContain('"/status"');
		expect(readFileSync(join(cwd, "my-api/.routa/testing.gen.ts"), "utf8")).toContain(
			'"src/routes/status/route.ts": () => import("../src/routes/status/route.js"),',
		);
		const packageJson = readFileSync(join(cwd, "my-api/package.json"), "utf8");
		expect(packageJson).toContain('"dev": "routa dev"');
		expect(packageJson).toContain('"start": "routa start"');
		expect(packageJson).toContain('"generate": "routa generate"');
		expect(packageJson).toContain('"test": "vitest run"');
		expect(packageJson).not.toContain('"packageManager"');
		expect(packageJson).toContain('"vitest"');
		expect(packageJson).toContain('"typescript": "^7.0.2"');
		expect(packageJson).toContain('"lint": "oxlint && oxfmt --check"');
		expect(packageJson).toContain('"oxlint-tsgolint"');
		expect(packageJson).not.toContain("biome");
		// hono and zod are peer dependencies of @routa-ts/core, so the app declares them.
		expect(packageJson).toContain('"hono"');
		expect(packageJson).toContain('"zod"');
		expect(readFileSync(join(cwd, "my-api/README.md"), "utf8")).toContain(
			"<package-manager> run dev",
		);
		expect(readFileSync(join(cwd, "my-api/src/routa.ts"), "utf8")).toContain("createRouta");
		expect(readFileSync(join(cwd, "my-api/.vscode/settings.json"), "utf8")).toContain(
			"files.readonlyInclude",
		);
	});

	it("declares the same Zod range as the @routa-ts/core peer", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-zod-"));
		createProject("my-api", cwd);
		const core = JSON.parse(
			readFileSync(new URL("../../core/package.json", import.meta.url), "utf8"),
		) as { peerDependencies: { zod: string } };
		const app = JSON.parse(readFileSync(join(cwd, "my-api/package.json"), "utf8")) as {
			dependencies: { zod: string };
		};

		expect(app.dependencies.zod).toBe(core.peerDependencies.zod);
	});

	it("uses the target directory basename as the package name", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-nested-"));
		createProject("apps/my-api", cwd);

		expect(readFileSync(join(cwd, "apps/my-api/package.json"), "utf8")).toContain(
			'"name": "my-api"',
		);
		expect(readFileSync(join(cwd, "apps/my-api/README.md"), "utf8")).toContain("# my-api");
	});

	it("rejects target directories that escape the working directory", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-escape-"));

		expect(() => createProject("../outside-api", cwd)).toThrow(
			"Target directory must stay under the current working directory",
		);
	});

	it("rejects target basenames that are invalid package names", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-invalid-name-"));

		expect(() => createProject("My API", cwd)).toThrow(
			"Invalid package name from target directory: My API",
		);
	});

	it("rejects target basenames reserved by npm package naming rules", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-reserved-name-"));

		expect(() => createProject("node_modules", cwd)).toThrow(
			"Invalid package name from target directory: node_modules",
		);
		expect(() => createProject("favicon.ico", cwd)).toThrow(
			"Invalid package name from target directory: favicon.ico",
		);
	});

	it("prints a create summary and next steps in non-interactive mode", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-run-"));
		const stdout = process.stdout.write;
		let output = "";
		process.stdout.write = ((chunk: string) => {
			output += chunk;
			return true;
		}) as typeof process.stdout.write;

		try {
			const code = await runCreate(["my-api", "--no-openapi", "--no-git", "--no-install"], cwd);

			expect(code).toBe(0);
			expect(output).toContain("Let's configure your Routa API");
			expect(output).toContain("About to create:");
			expect(output).toContain("OpenAPI starter: no");
			expect(output).toMatch(/(?:npm|pnpm|yarn|bun) install/);
			expect(output).toMatch(/(?:npm run|pnpm|yarn|bun run) dev/);
			expect(existsSync(join(cwd, "my-api/openapi.yaml"))).toBe(false);
			expect(existsSync(join(cwd, "my-api/.routa/manifest.json"))).toBe(false);
			expect(readFileSync(join(cwd, "my-api/package.json"), "utf8")).not.toContain("openapi:check");
			expect(readFileSync(join(cwd, "my-api/README.md"), "utf8")).not.toContain(
				"<package-manager> run openapi:check",
			);
		} finally {
			process.stdout.write = stdout;
		}
	});

	it("does not require final confirmation when all inputs are provided", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-yes-"));
		const stdinIsTTY = process.stdin.isTTY;
		const stdoutIsTTY = process.stdout.isTTY;

		Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
		Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });

		try {
			const code = await runCreate(
				["my-api", "--no-openapi", "--no-git", "--no-install", "--yes"],
				cwd,
			);

			expect(code).toBe(0);
			expect(existsSync(join(cwd, "my-api/package.json"))).toBe(true);
		} finally {
			Object.defineProperty(process.stdin, "isTTY", {
				value: stdinIsTTY,
				configurable: true,
			});
			Object.defineProperty(process.stdout, "isTTY", {
				value: stdoutIsTTY,
				configurable: true,
			});
		}
	});

	it.each(["--help", "-h"])("prints usage for %s and creates nothing", async (flag) => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-help-"));
		const { code, stdout, stderr } = await captureCreate([flag], cwd);

		expect(code).toBe(0);
		expect(stdout).toContain("Usage: create-routa-ts [dir] [options]");
		expect(stdout).toContain("--no-install");
		expect(stderr).toBe("");
		expect(readdirSync(cwd)).toEqual([]);
	});

	it("rejects an unknown flag and creates nothing", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-unknown-flag-"));
		const { code, stderr } = await captureCreate(["my-api", "--typescript"], cwd);

		expect(code).toBe(1);
		expect(stderr).toContain('Unknown option "--typescript".');
		expect(stderr).toContain("--help");
		expect(readdirSync(cwd)).toEqual([]);
	});

	it.each([
		["yarn/4.9.2 npm/? node/v24.11.0 darwin arm64", true],
		["yarn/1.22.22 npm/? node/v24.11.0 darwin arm64", false],
		["pnpm/11.9.0 npm/? node/v24.11.0 darwin arm64", false],
	])("installs into node_modules when created by %s: %s", async (userAgent, written) => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-linker-"));
		vi.stubEnv("npm_config_user_agent", userAgent);

		const { code } = await captureCreate(
			["my-api", "--no-openapi", "--no-git", "--no-install"],
			cwd,
		);

		expect(code).toBe(0);
		expect(existsSync(join(cwd, "my-api/.yarnrc.yml"))).toBe(written);
		if (written) {
			expect(readFileSync(join(cwd, "my-api/.yarnrc.yml"), "utf8")).toContain(
				"nodeLinker: node-modules",
			);
		}
	});

	it("scaffolds a package inside an npm workspace and points commands at the root", async () => {
		const root = await mkdtemp(join(tmpdir(), "create-routa-ts-workspace-"));
		writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["services/*"] }));
		mkdirSync(join(root, "services"));
		vi.stubEnv("npm_config_user_agent", "npm/11.6.0 node/v24.11.0 darwin arm64");

		const { code, stdout } = await captureCreate(
			["api", "--no-openapi", "--no-git", "--no-install"],
			join(root, "services"),
		);

		expect(code).toBe(0);
		expect(existsSync(join(root, "services/api/package.json"))).toBe(true);
		expect(existsSync(join(root, "services/api/.gitignore"))).toBe(true);
		expect(existsSync(join(root, "services/api/.nvmrc"))).toBe(false);
		expect(existsSync(join(root, "services/api/.vscode"))).toBe(false);
		expect(readFileSync(join(root, "services/api/README.md"), "utf8")).not.toContain(".nvmrc");
		expect(stdout).toContain(
			"Use the following commands from the workspace root to start your app:\ncd ..\nnpm install\nnpm run dev -w services/api\n",
		);
	});

	it("scaffolds a standalone project when the workspace does not list its folder", async () => {
		const root = await mkdtemp(join(tmpdir(), "create-routa-ts-outside-workspace-"));
		writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
		mkdirSync(join(root, "scratch"));
		vi.stubEnv("npm_config_user_agent", "npm/11.6.0 node/v24.11.0 darwin arm64");

		const { code, stdout } = await captureCreate(
			["scratch/api", "--no-openapi", "--no-git", "--no-install"],
			root,
		);

		expect(code).toBe(0);
		expect(existsSync(join(root, "scratch/api/.nvmrc"))).toBe(true);
		expect(stdout).toContain(
			"Use the following commands to start your app:\ncd scratch/api\nnpm install\nnpm run dev\n",
		);
		expect(stdout).not.toContain("from the workspace root");
	});

	it.each([
		["pnpm-workspace.yaml", "packages:\n  - 'apps/**'\n  - '!apps/legacy'\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages:\n  - 'apps/**'\n  - '!apps/legacy'\n", "apps/legacy", false],
		[
			"package.json",
			JSON.stringify({ workspaces: { packages: ["./services/*"] } }),
			"services/api",
			true,
		],
		["pnpm-workspace.yaml", "packages:\n  # API packages\n  - 'apps/*'\n", "apps/api", true],
		[
			"pnpm-workspace.yaml",
			"packages:\n  - libs/*\n\n  - apps/*\nallowBuilds:\n  esbuild: true\n",
			"apps/api",
			true,
		],
		["pnpm-workspace.yaml", "packages:\n  - libs/*\ncatalog:\n  - apps/*\n", "apps/api", false],
		["pnpm-workspace.yaml", "packages:\n  - apps/api#archive\n", "apps/api", false],
		["pnpm-workspace.yaml", "packages:\n  - apps/* # API packages\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages: # apps\n  - 'apps/*'\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages: ['libs/*', apps/*] # flow\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages: [libs/*]\n", "apps/api", false],
		["pnpm-workspace.yaml", "packages: [apps/*, '!apps/api'] # [legacy]\n", "apps/api", false],
		["pnpm-workspace.yaml", "packages: ['libs/[a-c]', 'apps/*']\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages: [\n  'libs/*',\n  apps/*,\n]\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages: [team's/*, apps/*]\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages: ['team''s/[a-c]', 'apps/*']\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages:\n  - 'team''s/*'\n  - \"apps/*\"\n", "apps/api", true],
		["pnpm-workspace.yaml", "packages:\n  - 'team''s/*'\n", "team's/api", true],
		["pnpm-workspace.yaml", "packages: ['team''s/*']\n", "team's/api", true],
		[
			"pnpm-workspace.yaml",
			"packages:\n- apps/*\nallowBuilds:\n  esbuild: true\n",
			"apps/api",
			true,
		],
		["pnpm-workspace.yaml", "packages:\n- libs/*\nother:\n- apps/*\n", "apps/api", false],
		["pnpm-workspace.yaml", 'packages: ["\\x61pps/*"]\n', "apps/api", true],
		[
			"pnpm-workspace.yaml",
			"packages:\n  - 'apps/*'\n  - '!apps/api' # retired\n",
			"apps/api",
			false,
		],
		[
			"pnpm-workspace.yaml",
			"packages: [\n  'apps/*', # active apps\n  '!apps/api'\n]\n",
			"apps/api",
			false,
		],
	])("reads %s to decide whether %s lists the folder", async (file, content, target, member) => {
		const root = await mkdtemp(join(tmpdir(), "create-routa-ts-workspace-patterns-"));
		writeFileSync(join(root, file), content);
		vi.stubEnv("npm_config_user_agent", "pnpm/11.9.0 npm/? node/v24.11.0 darwin arm64");

		await captureCreate([target, "--no-openapi", "--no-git", "--no-install"], root);

		expect(existsSync(join(root, target, ".nvmrc"))).toBe(!member);
	});

	it.each([
		["pnpm/11.9.0 npm/? node/v24.11.0 darwin arm64", "pnpm --filter api dev"],
		["yarn/4.9.2 npm/? node/v24.11.0 darwin arm64", "yarn workspace api dev"],
		["bun/1.3.0 npm/? node/v24.11.0 darwin arm64", "bun run --filter api dev"],
	])("runs a workspace package's dev script through %s", async (userAgent, command) => {
		const root = await mkdtemp(join(tmpdir(), "create-routa-ts-workspace-pm-"));
		writeFileSync(join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
		writeFileSync(join(root, "package.json"), JSON.stringify({ workspaces: ["apps/*"] }));
		vi.stubEnv("npm_config_user_agent", userAgent);

		const { stdout } = await captureCreate(
			["apps/api", "--no-openapi", "--no-git", "--no-install"],
			root,
		);

		expect(stdout).toContain(`${command}\n`);
		expect(stdout).not.toContain("cd ");
	});

	it("does not treat short flags as the target directory", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-short-flag-"));
		const code = await runCreate(["-y", "--no-openapi", "--no-git", "--no-install"], cwd);

		expect(code).toBe(0);
		expect(existsSync(join(cwd, "routa-app/package.json"))).toBe(true);
		expect(existsSync(join(cwd, "-y/package.json"))).toBe(false);
	});

	it("exits non-zero when git init fails", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-git-fail-"));
		spawnSyncMock.mockReturnValue({ status: 1, stderr: "fatal: not a git repository" });
		const stdout = process.stdout.write;
		const stderr = process.stderr.write;
		let errorOutput = "";
		process.stdout.write = (() => true) as typeof process.stdout.write;
		process.stderr.write = ((chunk: string) => {
			errorOutput += chunk;
			return true;
		}) as typeof process.stderr.write;

		try {
			const code = await runCreate(["my-api", "--no-openapi", "--git", "--no-install"], cwd);

			expect(code).toBe(1);
			expect(errorOutput).toContain("git init failed.");
			expect(existsSync(join(cwd, "my-api/package.json"))).toBe(true);
			expect(spawnSyncMock).toHaveBeenCalledWith(
				"git",
				["init"],
				expect.objectContaining({ cwd: join(cwd, "my-api") }),
			);
		} finally {
			process.stdout.write = stdout;
			process.stderr.write = stderr;
		}
	});

	it("exits non-zero when pnpm install fails", async () => {
		vi.stubEnv("npm_config_user_agent", "pnpm/11.9.0");
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-install-fail-"));
		spawnSyncMock.mockReturnValue({ status: 1, stderr: "ERR_PNPM_NO_MATCHING_VERSION" });
		const stdout = process.stdout.write;
		const stderr = process.stderr.write;
		let errorOutput = "";
		process.stdout.write = (() => true) as typeof process.stdout.write;
		process.stderr.write = ((chunk: string) => {
			errorOutput += chunk;
			return true;
		}) as typeof process.stderr.write;

		try {
			const code = await runCreate(["my-api", "--no-openapi", "--no-git", "--install"], cwd);

			expect(code).toBe(1);
			expect(errorOutput).toContain('Command "pnpm install" did not run successfully.');
			expect(existsSync(join(cwd, "my-api/package.json"))).toBe(true);
			expect(spawnSyncMock).toHaveBeenCalledWith(
				"pnpm",
				["install"],
				expect.objectContaining({ cwd: join(cwd, "my-api") }),
			);
		} finally {
			process.stdout.write = stdout;
			process.stderr.write = stderr;
		}
	});

	it("uses workspace packages for examples inside the Routa monorepo", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "create-routa-ts-workspace-"));
		writeFileSync(
			join(cwd, "pnpm-workspace.yaml"),
			'packages:\n  - "packages/*"\n  - "examples/*"\n',
		);
		mkdirSync(join(cwd, "examples"));

		expect(resolveRoutaVersion(join(cwd, "examples"), "basic-api")).toBe("workspace:*");
		expect(resolveRoutaVersion(cwd, "outside-api")).toBe("latest");
	});

	describe("terminal color", () => {
		const stdoutIsTTY = process.stdout.isTTY;

		afterEach(() => {
			Object.defineProperty(process.stdout, "isTTY", { value: stdoutIsTTY, configurable: true });
		});

		function useTerminal(
			env: { FORCE_COLOR?: string; NO_COLOR?: string; CI?: string },
			isTTY: boolean,
		): void {
			vi.stubEnv("FORCE_COLOR", env.FORCE_COLOR);
			vi.stubEnv("NO_COLOR", env.NO_COLOR);
			vi.stubEnv("CI", env.CI);
			Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
		}

		it("colors output only when stdout is a TTY", () => {
			useTerminal({}, true);
			expect(shouldUseColor()).toBe(true);

			useTerminal({}, false);
			expect(shouldUseColor()).toBe(false);
		});

		it("disables color for NO_COLOR and CI", () => {
			useTerminal({ NO_COLOR: "1" }, true);
			expect(shouldUseColor()).toBe(false);

			useTerminal({ CI: "true" }, true);
			expect(shouldUseColor()).toBe(false);
		});

		it("lets FORCE_COLOR override NO_COLOR, CI, and the TTY check", () => {
			useTerminal({ FORCE_COLOR: "1", NO_COLOR: "1", CI: "true" }, false);
			expect(shouldUseColor()).toBe(true);

			useTerminal({ FORCE_COLOR: "0" }, true);
			expect(shouldUseColor()).toBe(false);
		});

		it("wraps styled text in ANSI codes only when color is enabled", () => {
			expect(createUi(true).error("failed")).toBe("\u001b[31mfailed\u001b[0m");
			expect(createUi(false).error("failed")).toBe("failed");
		});
	});
});

async function captureCreate(argv: string[], cwd: string) {
	const stdoutWrite = process.stdout.write;
	const stderrWrite = process.stderr.write;
	let stdout = "";
	let stderr = "";
	process.stdout.write = ((chunk: string) => {
		stdout += chunk;
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = ((chunk: string) => {
		stderr += chunk;
		return true;
	}) as typeof process.stderr.write;

	try {
		return { code: await runCreate(argv, cwd), stdout, stderr };
	} finally {
		process.stdout.write = stdoutWrite;
		process.stderr.write = stderrWrite;
	}
}
