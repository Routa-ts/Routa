import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const validatorPreload =
	"--import=" + new URL("./track-validator.mjs", import.meta.url).href;
export function trackValidator(child) {
	let pid = "";
	child.stdio[3].on("data", (chunk) => (pid += chunk));
	return {
		get pid() {
			return pid.trim();
		},
		stop() {
			if (/^\d+\n$/.test(pid) && Number(pid) > 1) killGroup(Number(pid));
			child.stdio[3].destroy();
		},
	};
}

export async function checkLifecycle(cwd, freePort) {
	for (const mode of [
		"validator-exit",
		"early-validation-tree",
		"validated",
		"early-independent",
		"early-validation-double",
		"early-validation-valid",
		"early-validation-schema",
		"early-validation-retry",
		"retry",
		"persistent",
		"parser",
		"killed",
		"early-validation-stall",
		"descriptors",
		"denied",
		"schema",
		"permission",
		"budget",
		"config",
		"route",
		"address",
		"occupied",
		"early-validation",
		"early-validation-group",
		"drain",
		"early",
		"early-group",
		"early-observer",
		"early-observer-group",
		"clean",
		"group",
		"late",
		"env",
		"failure",
		"hang",
		"startup",
		"fatal",
		"sink",
		"interrupt",
	]) {
		const early = mode.startsWith("early");
		const port = await freePort();
		const url = "http://127.0.0.1:" + port + "/status";
		const blocker = mode === "occupied" ? createServer() : undefined;
		if (blocker) {
			blocker.listen(port, "127.0.0.1");
			await once(blocker, "listening");
		}
		const startupFailure = [
			"startup",
			"parser",
			"killed",
			"validator-exit",
			"descriptors",
			"denied",
			"schema",
			"permission",
			"budget",
			"config",
			"route",
			"occupied",
		].includes(mode);
		if (mode === "address")
			writeFileSync(join(cwd, ".listener.env"), "HOST=127.0.0.1\nPORT=" + port + "\n", {
				flag: "wx",
			});
		const invalidSchema = mode === "schema" || mode === "early-validation-schema";
		const invalidRoute = join(cwd, "src/routes/invalid.ts");
		if (invalidSchema)
			writeFileSync(
				invalidRoute,
				`
import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
export default createRouteRoot("/invalid")({
	get: createRoute({
		responses: { success: { status: 200, schema: z.string().transform(() => "SECRET_SENTINEL") } },
		run: () => ({type:"success",data:"ok"}),
	}),
});
`,
				{ flag: "wx" },
			);
		const child = spawn(
			process.execPath,
			[
				...(mode === "denied" ? ["--permission", "--allow-fs-read=*"] : [validatorPreload]),
				join(cwd, "node_modules/@routa-ts/cli/dist/index.js"),
				"start",
			],
			{
				cwd,
				detached: true,
				env: {
					...process.env,
					...(early
					|| ["permission", "persistent", "parser", "killed", "validator-exit"].includes(mode)
						? { NODE_OPTIONS: "--import=" + new URL("./before-runtime.mjs", import.meta.url).href }
						: {}),
					PROBE: mode,
					HOST: mode === "address" ? undefined : "127.0.0.1",
					PORT: mode === "address" ? undefined : String(port),
				},
				stdio: ["ignore", "pipe", "pipe", "pipe"],
			},
		);
		let out = "",
			err = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (err += chunk));
		const closed = once(child, "close");
		// The validator has its own process group, even in ordinary startup cases.
		const validator = trackValidator(child);
		function killFixtures() {
			validator.stop();
			// Descendants can retain the pipes even after their leader exits.
			if (child.pid) killGroup(child.pid);
			child.stdout.destroy();
			child.stderr.destroy();
		}
		let timer;
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => {
				killFixtures();
				resolve(null);
			}, 10000);
		});
		try {
			const signal = AbortSignal.timeout(8000);
			let began = 0;
			if (mode === "fatal") {
				// Inject a fatal error on the actual listener. No signal should be needed to
				// enforce the budget while the registered cleanup remains pending.
				while (child.exitCode === null && !out.includes("releasing")) {
					signal.throwIfAborted();
					await fetch(url, { signal }).catch(() => null);
					await delay(15);
				}
			} else if (!startupFailure && mode !== "validated") {
				while (true) {
					signal.throwIfAborted();
					assert.equal(child.exitCode, null, err);
					if (early) {
						if (/validating \d+\n/.test(out) || out.includes("bootstrapping")) break;
					} else if (mode === "env" || mode === "late") {
						if (out.includes(mode === "env" ? "loading" : "building")) break;
					} else {
						const response = await fetch(url, { signal }).catch(() => null);
						if (response) {
							assert.equal(response.status, 200);
							await response.text();
							break;
						}
					}
					await delay(15);
				}
				if (mode === "clean") {
					const literal = await fetch(new URL("/literal", url), { signal });
					assert.equal(literal.status, 204);
				}
				let response;
				if (mode === "drain") {
					response = fetch(new URL("/drain", url), { signal }).catch(() => null);
					while (!out.includes("admitted")) await delay(10, undefined, { signal });
				}
				began = performance.now();
				if (mode === "early-validation-tree") {
					// A supervisor may signal the detached validator before the CLI.
					while (!validator.pid) await delay(5, undefined, { signal });
					process.kill(Number(validator.pid), "SIGTERM");
					child.kill("SIGTERM");
				} else if (mode === "group" || mode.endsWith("-group")) process.kill(-child.pid, "SIGINT");
				else child.kill(mode === "interrupt" ? "SIGINT" : "SIGTERM");
				if (mode === "early-validation-retry") {
					while (!out.includes("blocked") || !validator.pid) await delay(10, undefined, { signal });
					assert.ok(alive(Number(validator.pid)));
					child.kill("SIGINT");
				}
				if (mode === "retry") {
					while (!err && child.exitCode === null) await delay(10, undefined, { signal });
					assert.equal(JSON.parse(err).code, "signalDeliveryFailed");
					assert.equal(JSON.parse(err).reason, "EPERM");
					assert.equal((await fetch(url, { signal })).status, 200);
					child.kill("SIGTERM");
				}
				if (response) {
					assert.equal((await response)?.status, 204);
				}
				if (mode === "hang" || mode === "env") {
					await delay(300);
					child.kill("SIGINT");
				}
			}
			const result = await Promise.race([closed, timeout]);
			assert.ok(result, "Timed out waiting for CLI exit in " + mode);
			const [code, killed] = result;
			const elapsed = performance.now() - began;
			console.log(mode, code, killed, out.trim(), err.trim());
			assert.equal(killed, null);
			if (mode !== "denied") assert.match(validator.pid, /^\d+$/);
			const expired = mode === "env" || mode === "hang" || mode === "fatal";
			const failed =
				invalidSchema || expired || mode === "sink" || mode === "failure" || startupFailure;
			if (mode === "validated") {
				assert.equal(code, 0);
				assert.equal(err, "");
				assert.equal(out, "");
				continue;
			}
			if (mode === "early-independent") {
				assert.equal(code, 137);
				assert.equal(out.trim(), "bootstrapping");
				assert.equal(JSON.parse(err).code, "signalDeliveryFailed");
				assert.equal(JSON.parse(err).reason, "EPERM");
				continue;
			}
			assert.equal(code, failed ? 1 : 0);
			if (mode === "drain") assert.match(out, /admitted\nfinished\nreleasing\nreleased/);
			if (early) {
				if (mode.startsWith("early-validation")) {
					assert.match(out.trim(), /^validating \d+(?:\nblocked)?$/);
					for (const pid of [validator.pid, out.trim().split(/\s+/)[1]]) {
						while (alive(Number(pid))) await delay(10, undefined, { signal });
					}
					if (
						[
							"early-validation-retry",
							"early-validation-valid",
							"early-validation-schema",
						].includes(mode)
					) {
						const lines = err
							.trim()
							.split("\n")
							.map((line) => JSON.parse(line));
						assert.equal(lines.length, invalidSchema ? 2 : 1);
						assert.equal(lines[0].code, "signalDeliveryFailed");
						assert.equal(lines[0].reason, "EPERM");
						if (invalidSchema) {
							assert.equal(lines[1].code, "projectValidationFailed");
							assert.equal(lines[1].reason, "ROUTA_RESPONSE_SCHEMA_MUTATION");
						}
						assert.doesNotMatch(err, /SECRET_SENTINEL/);
					} else assert.equal(err, "");
				} else {
					assert.equal(err, "");
					assert.equal(out.trim(), "bootstrapping");
				}
				continue;
			}
			assert.doesNotMatch(out + err, /SECRET_SENTINEL|node_modules/);
			if (failed) {
				const lines = err
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line));
				if (mode === "sink") assert.equal(lines.shift()?.event, "routa.logger.sink_failed");
				assert.equal(lines.length, 1);
				if (mode === "denied" || mode === "descriptors") {
					assert.equal(lines[0].code, "runtimeLaunchFailed");
					assert.equal(lines[0].reason, mode === "denied" ? "ERR_ACCESS_DENIED" : "EMFILE");
					assert.match(lines[0].hint, /permissions/);
					continue;
				}
				if (mode === "parser" || mode === "killed" || mode === "validator-exit") {
					if (mode !== "parser") {
						assert.match(out.trim(), /^validating \d+$/);
						const parser = Number(out.trim().split(" ")[1]);
						while (alive(parser)) await delay(10, undefined, { signal });
					}
					assert.equal(lines[0].code, "projectValidationFailed");
					if (mode === "killed") assert.equal(lines[0].signal, "SIGKILL");
					else assert.match(lines[0].hint, /TypeScript/);
					continue;
				}
				if (mode === "schema") {
					assert.equal(lines[0].code, "projectValidationFailed");
					assert.equal(lines[0].reason, "ROUTA_RESPONSE_SCHEMA_MUTATION");
					assert.equal(lines[0].file, "src/routes/invalid.ts");
					assert.match(lines[0].hint, /routa check/);
					assert.ok(err.length < 512);
					continue;
				}
				if (mode === "permission") {
					assert.equal(lines[0].code, "projectValidationFailed");
					assert.equal(lines[0].reason, "EACCES");
					assert.equal(lines[0].file, "src/routes/status/route.ts");
					continue;
				}
				assert.ok(lines[0].pending);
				const diagnostic = lines[0];
				if (mode === "budget") {
					assert.equal(diagnostic.code, "invalidShutdownTimeoutMs");
					assert.match(diagnostic.hint, /shutdownTimeoutMs/);
					assert.equal(out, "");
					continue;
				}
				if (mode === "config" || mode === "route") {
					assert.equal(diagnostic.code, "moduleLoadFailed");
					assert.match(diagnostic.hint, /imports/);
					assert.equal(diagnostic.phase, "configuration");
					if (mode === "route") assert.equal(diagnostic.file, "src/routes/drain/route.ts");
					else assert.match(diagnostic.hint, /src\/routa.ts/);
					assert.equal(out, "");
					continue;
				}
				if (mode === "occupied") {
					assert.equal(diagnostic.code, "addressInUse");
					assert.equal(diagnostic.phase, "listener");
					assert.match(out, /released/);
					continue;
				}
				if (mode === "startup") assert.match(diagnostic.hint, /route registration/);
				assert.match(err, /pending/);
				assert.match(
					err,
					expired ? /deadlineExceeded/ : mode === "startup" ? /startupFailed/ : /cleanupFailed/,
				);
			} else if (mode !== "retry") assert.equal(err, "");
			if (expired) {
				if (mode === "fatal") {
					assert.match(err, /listenerFailed/);
					assert.match(err, /"reason":"EACCES"/);
				} else
					assert.ok(elapsed >= 450 && elapsed < 790, "repeated signal changed budget: " + elapsed);
				assert.match(err, mode === "env" ? /"initialization":1/ : /"applicationCleanup":1/);
			}
			assert.equal(out.match(/releasing/g)?.length ?? 0, mode === "env" ? 0 : 1);
			if (!failed || mode === "startup") assert.match(out, /released/);
			await assert.rejects(fetch(url, { signal: AbortSignal.timeout(500) }), /fetch failed/);
		} finally {
			if (invalidSchema) unlinkSync(invalidRoute);
			if (mode === "address") unlinkSync(join(cwd, ".listener.env"));
			blocker?.close();
			clearTimeout(timer);
			killFixtures();
		}
	}
}
export function killGroup(pid) {
	try {
		process.kill(-pid, "SIGKILL");
	} catch (error) {
		if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
	}
}
function alive(pid) {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if (error.code !== "ESRCH") throw error;
		return false;
	}
	// Linux keeps an exited process as a zombie until its new parent reaps it, and signal 0
	// still reaches a zombie. Where /proc exists, read the state instead.
	if (!existsSync("/proc/self/stat")) return true;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat[stat.lastIndexOf(")") + 2] !== "Z";
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
		return false;
	}
}
