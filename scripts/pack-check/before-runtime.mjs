import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

if (process.env.PROBE === "permission") {
	const read = fs.readFileSync;
	fs.readFileSync = function (path, ...args) {
		if (String(path).endsWith("/src/routes/status/route.ts"))
			throw Object.assign(new Error("SECRET_SENTINEL"), { code: "EACCES", path });
		return read(path, ...args);
	};
	syncBuiltinESMExports();
} else if (process.env.PROBE.startsWith("early-validation")) {
	// Signal while the validator has sent a request to TypeScript and is reading its reply.
	const spawn = childProcess.spawn;
	childProcess.spawn = function (file, args, ...rest) {
		const child = spawn(file, args, ...rest);
		if (args?.includes("--api")) {
			const read = fs.readSync;
			fs.readSync = function (fd, ...params) {
				if (fd === child.stdout._handle.fd) {
					fs.readSync = read;
					syncBuiltinESMExports();
					fs.writeSync(2, "validating\n");
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
				}
				return read(fd, ...params);
			};
			syncBuiltinESMExports();
		}
		return child;
	};
	syncBuiltinESMExports();
} else if (basename(process.argv[1]) === "runtime.js") {
	console.log("bootstrapping");
	setInterval(() => {}, 60000);
	await new Promise(() => {});
}
