import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

if (process.env.PROBE.startsWith("early-validation")) {
	// Hold synchronous preparation at the first read of application configuration.
	const read = fs.readFileSync;
	fs.readFileSync = function (file, ...args) {
		if (String(file).endsWith("/src/routa.ts")) {
			fs.readFileSync = read;
			syncBuiltinESMExports();
			console.log("bootstrapping");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
		}
		return read(file, ...args);
	};
	syncBuiltinESMExports();
} else if (basename(process.argv[1]) === "runtime.js") {
	console.log("bootstrapping");
	// No readiness message will ever arrive. The outer process-group timeout bounds this probe.
	setInterval(() => {}, 60000);
	await new Promise(() => {});
}
