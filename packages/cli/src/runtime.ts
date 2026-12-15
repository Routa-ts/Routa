#!/usr/bin/env node

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";
import type { RequestErrorDiagnostic } from "@routa-ts/core";
import {
	createProjectApplication as createApplicationFromModules,
	EnvironmentInitializationError,
	type ProjectApplication,
} from "@routa-ts/core/hono";

type RuntimeMode = "dev" | "start";

/**
 * Starts the Routa API server for a working directory.
 *
 * Application services are constructed before the server listens. When the listener fails to
 * start, the services are released and the listener failure stays the reported error.
 *
 * @param cwd - The working directory that contains the Routa project files.
 * @param runtimeRoot - The directory containing source or compiled runtime modules.
 * @param runtimeMode - The explicit `dev` or `start` command mode.
 * @throws When the services factory fails, or the listen options are invalid
 */
export async function startRuntime(
	cwd: string,
	runtimeRoot: string,
	runtimeMode: RuntimeMode,
): Promise<void> {
	const { application, config, logger, routes } = await createProjectApplication(
		cwd,
		runtimeRoot,
		runtimeMode,
	);
	const hostname = process.env.HOST ?? config.host ?? "127.0.0.1";
	const port = Number(process.env.PORT ?? config.port ?? 3000);
	// No request was accepted when the listener fails, so the services can be released at once.
	// The event says how many callbacks failed, never their errors' text, which may carry
	// credentials or personal data.
	const release = () =>
		application.dispose().catch((cleanupError: unknown) => {
			try {
				logger?.error("services.cleanup_failed", "Application service cleanup failed.", {
					failureCount: cleanupError instanceof AggregateError ? cleanupError.errors.length : 1,
				});
			} catch {
				// A failing logger must not replace the startup error.
			}
		});
	let server: ReturnType<typeof serve>;

	try {
		server = serve({ fetch: application.fetch, hostname, port }, () => {
			logger?.info("api.started", "Routa API started.", {
				host: hostname,
				port,
				routes: routes.length,
			});
		});
	} catch (error) {
		// An invalid listen option, such as a port out of range, throws before listening.
		await release();
		throw error;
	}

	server.once("error", (error) => {
		process.exitCode = 1;
		// Stop listening and start releasing first, so neither waits on a logger that throws.
		server.close();
		void release();

		try {
			logger?.error("api.start_failed", "Routa API failed to start.", {
				error: error instanceof Error ? error.message : String(error),
				host: hostname,
				port,
			});
		} catch {
			// A throw here would end the process before the release above finishes.
		}

		// Outside the logger, so the cause reads plainly even with logging off or redirected.
		if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
			console.error(
				`Port ${port} on ${hostname} is already in use. Stop the process using it, or set PORT to another port.`,
			);
		}
	});
}

/**
 * Builds a project's application instance without listening, importing its modules from
 * `runtimeRoot`.
 *
 * @param cwd - The working directory that contains the Routa project files.
 * @param runtimeRoot - The directory containing source or compiled runtime modules.
 * @param runtimeMode - The explicit `dev` or `start` command mode.
 * @throws When a route file, `src/routa.ts`, and the generated metadata disagree, or when the
 *   services factory fails
 */
export function createProjectApplication(
	cwd: string,
	runtimeRoot: string,
	runtimeMode: RuntimeMode,
): Promise<ProjectApplication> {
	return createApplicationFromModules(
		(file) => import(pathToFileURL(runtimePath(cwd, runtimeRoot, file)).href),
		runtimeMode === "dev"
			? { runtimeMode, defaultOnRequestError: printRequestError }
			: { runtimeMode },
	);
}

/**
 * Prints a failed request and the value it threw, stack included, in `routa dev`, where Routa's
 * logs leave the error's text out. `onRequestError` in `src/routa.ts` replaces it.
 */
function printRequestError(error: unknown, diagnostic: RequestErrorDiagnostic): void {
	console.error(
		`${diagnostic.method} ${diagnostic.route} failed with ${diagnostic.status} (${diagnostic.code} in ${diagnostic.stage}). Routa dev prints this because src/routa.ts sets no onRequestError.`,
		error,
	);
}

function runtimePath(cwd: string, runtimeRoot: string, file: string): string {
	const runtimeFile = runtimeRoot === cwd ? file : file.replace(/\.ts$/, ".js");
	return join(runtimeRoot, runtimeFile);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const cwd = process.argv[2] ?? process.cwd();
	const runtimeRoot = process.argv[3] ?? cwd;
	const runtimeMode = process.argv[4];

	if (runtimeMode !== "dev" && runtimeMode !== "start") {
		throw new Error('Routa runtime mode must be explicitly set to "dev" or "start".');
	}

	try {
		await startRuntime(cwd, runtimeRoot, runtimeMode);
	} catch (error) {
		if (!(error instanceof EnvironmentInitializationError)) throw error;
		const diagnostic =
			error.code === "ROUTA_ENV_LOAD_FAILED"
				? "The env loader threw or rejected.\nSuggestion: Check the required environment variables and validation in your loader. Routa omits the original error to protect sensitive values."
				: "The env loader returned an invalid value.\nSuggestion: Return a non-null object that is not an array.";
		// Flush the diagnostic before exiting, even if the application opened handles during import.
		process.stderr.write(`${error.code}: src/routa.ts: ${diagnostic}\n`, () => process.exit(1));
	}
}
