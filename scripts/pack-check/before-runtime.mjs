import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const mode = process.env.PROBE;
if (mode === "persistent") setInterval(() => {}, 60000);
else if (mode === "parser") {
	const spawn = childProcess.spawn;
	childProcess.spawn = function (file, args, ...rest) {
		return spawn(args?.includes("--api") ? "./package.json" : file, args, ...rest);
	};
	syncBuiltinESMExports();
} else if (mode === "permission") {
	const read = fs.readFileSync;
	fs.readFileSync = function (path, ...args) {
		if (String(path).endsWith("/src/routes/status/route.ts"))
			throw Object.assign(new Error("SECRET_SENTINEL"), { code: "EACCES", path });
		return read(path, ...args);
	};
	syncBuiltinESMExports();
} else if (mode === "killed" || mode.startsWith("early-validation")) {
	// Signal while the validator has sent a request to TypeScript and is reading its reply.
	const spawn = childProcess.spawn;
	childProcess.spawn = function (file, args, ...rest) {
		const child = spawn(file, args, ...rest);
		if (args?.includes("--print")) {
			if (mode === "killed" || mode === "early-validation-retry") {
				// macOS can report EPERM for a group with only zombies left.
				const kill = process.kill;
				process.kill = (pid, signal) => {
					if (pid !== -child.pid) return kill(pid, signal);
					if (mode === "early-validation-retry") {
						process.kill = kill;
						console.log("blocked");
						throw Object.assign(new Error("SECRET_SENTINEL"), { code: "EPERM" });
					}
					try {
						kill(pid, signal);
					} catch {}
					throw Object.assign(new Error("SECRET_SENTINEL"), { code: "EPERM" });
				};
			}
			child.on("message", (message) => {
				if (message?.parser) console.log("validating", message.parser);
			});
		}
		if (args?.includes("--api")) {
			const read = fs.readSync;
			fs.readSync = function (fd, ...params) {
				if (fd === child.stdout._handle.fd) {
					fs.readSync = read;
					syncBuiltinESMExports();
					if (mode === "killed") process.kill(process.pid, "SIGKILL");
					if (mode === "early-validation-stall" || mode === "early-validation-retry")
						child.kill("SIGSTOP");
					process.send({ parser: child.pid });
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
				}
				return read(fd, ...params);
			};
			syncBuiltinESMExports();
		}
		return child;
	};
	syncBuiltinESMExports();
} else if (mode.startsWith("early") && basename(process.argv[1]) === "runtime.js") {
	if (mode.includes("observer")) {
		process.on("SIGTERM", () => {});
		process.on("SIGINT", () => {});
	}
	console.log("bootstrapping");
	setInterval(() => {}, 60000);
	await new Promise(() => {});
}
