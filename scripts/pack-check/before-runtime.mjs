// Hold the child before its static imports so the harness can target the bootstrap window.
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

if (basename(process.argv[1]) === "runtime.js") {
	console.log("bootstrapping");
	await delay(300);
}
