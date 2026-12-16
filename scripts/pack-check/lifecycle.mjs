import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export async function checkLifecycle(cwd, freePort) {
	for (const mode of [
		"early",
		"early-group",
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
		const child = spawn(
			process.execPath,
			[join(cwd, "node_modules/@routa-ts/cli/dist/index.js"), "start"],
			{
				cwd,
				detached: true,
				env: {
					...process.env,
					...(early
						? { NODE_OPTIONS: "--import=" + new URL("./before-runtime.mjs", import.meta.url).href }
						: {}),
					PROBE: mode,
					HOST: "127.0.0.1",
					PORT: String(port),
				},
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		let out = "",
			err = "";
		child.stdout.on("data", (chunk) => (out += chunk));
		child.stderr.on("data", (chunk) => (err += chunk));
		const closed = once(child, "close");
		const timer = setTimeout(() => {
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		}, 10000);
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
			} else if (mode !== "startup") {
				while (true) {
					signal.throwIfAborted();
					assert.equal(child.exitCode, null, err);
					if (early) {
						if (out.includes("bootstrapping")) break;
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
				began = performance.now();
				if (mode === "group" || mode === "early-group") process.kill(-child.pid, "SIGINT");
				else child.kill(mode === "interrupt" ? "SIGINT" : "SIGTERM");
				if (mode === "hang" || mode === "env") {
					await delay(300);
					child.kill("SIGINT");
				}
			}
			const [code, killed] = await closed;
			const elapsed = performance.now() - began;
			console.log(mode, code, killed, out.trim(), err.trim());
			assert.equal(killed, null);
			const expired = mode === "env" || mode === "hang" || mode === "fatal";
			const failed = expired || mode === "sink" || mode === "failure" || mode === "startup";
			assert.equal(code, failed ? 1 : 0);
			if (early) {
				assert.equal(err, "");
				assert.equal(out.trim(), "bootstrapping");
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
				assert.ok(lines[0].pending);
				assert.match(err, /pending/);
				assert.match(
					err,
					expired ? /deadlineExceeded/ : mode === "startup" ? /startupFailed/ : /cleanupFailed/,
				);
			} else assert.equal(err, "");
			if (expired) {
				if (mode === "fatal") assert.match(err, /listenerFailed/);
				else
					assert.ok(elapsed >= 450 && elapsed < 790, "repeated signal changed budget: " + elapsed);
				assert.match(err, mode === "env" ? /"initialization":1/ : /"applicationCleanup":1/);
			}
			assert.equal(out.match(/releasing/g)?.length ?? 0, mode === "env" ? 0 : 1);
			if (!failed || mode === "startup") assert.match(out, /released/);
			await assert.rejects(fetch(url, { signal: AbortSignal.timeout(500) }), /fetch failed/);
		} finally {
			clearTimeout(timer);
			if (child.exitCode === null && child.signalCode === null) {
				try {
					process.kill(-child.pid, "SIGKILL");
				} catch {}
			}
		}
	}
}
