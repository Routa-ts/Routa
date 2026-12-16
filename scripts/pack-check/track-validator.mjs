// Loaded only in the CLI. Keep fixture ownership separate from application output.
import childProcess from "node:child_process";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const spawn = childProcess.spawn;
childProcess.spawn = function (file, args, options) {
	if (process.env.PROBE === "descriptors" && args.includes("--notify-ready")) {
		const child = new childProcess.ChildProcess();
		queueMicrotask(() =>
			child.emit("error", Object.assign(new Error("SECRET_SENTINEL"), { code: "EMFILE" })),
		);
		return child;
	}
	const child = spawn(file, args, options);
	if (process.env.PROBE === "retry" && args.includes("--notify-ready")) {
		const kill = child.kill.bind(child);
		child.kill = () => {
			child.kill = kill;
			let reads = 0;
			child.emit(
				"error",
				Object.defineProperty(new Error("SECRET_SENTINEL"), "code", {
					get: () => (++reads === 1 ? "EPERM" : "SECRET_SENTINEL"),
				}),
			);
			return false;
		};
	}
	if (options?.env?.ROUTA_START_VALIDATOR === "1" && child.pid)
		writeSync(3, String(child.pid) + "\n");
	return child;
};
syncBuiltinESMExports();
