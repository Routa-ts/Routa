import { channel } from "node:diagnostics_channel";
import type { Server } from "node:net";
import { createLogger, createRouta, defineServices } from "@routa-ts/core";
import { setTimeout as delay } from "node:timers/promises";

export interface AppServices {
	ready: boolean;
}
const defineAppServices = defineServices<AppServices>();
const mode = process.env.PROBE;
if (mode === "config") throw new Error("SECRET_SENTINEL");
if (mode === "clean") process.send?.("ready");
const pending = () => new Promise<void>(() => {});
let loaded = false;
export async function loadEnv() {
	loaded = true;
	if (mode === "address") process.loadEnvFile(".listener.env");
	if (mode === "env") {
		console.log("loading");
		await pending();
	}
	return {};
}
if (mode === "fatal") {
	channel("net.server.socket").subscribe((message) => {
		const { socket } = message as { socket: { server: Server } };
		let read = false;
		socket.server.emit(
			"error",
			Object.defineProperty(new Error("SECRET_SENTINEL"), "code", {
				get() {
					if (read) return "SECRET_SENTINEL";
					read = true;
					return "EACCES";
				},
			}),
		);
	});
}
export default createRouta({
	get port() {
		if (!loaded) throw new Error("Premature listener configuration");
		return 0;
	},
	logger:
		mode === "sink"
			? createLogger({
					sink: (event) => {
						if (event.event === "api.failed") throw new Error("SECRET_SENTINEL");
						return pending();
					},
				})
			: false,
	get lifecycle() {
		if (mode === "budget") return { shutdownTimeoutMs: Number.NaN };
		return { shutdownTimeoutMs: Object.hasOwn(this, "services") ? 500 : 0 };
	},
	env: loadEnv,
	services: defineAppServices(async ({ onCleanup }) => {
		onCleanup(async () => {
			console.log("releasing");
			if (mode === "hang" || mode === "fatal") await pending();
			if (mode === "failure" || mode === "sink") throw new Error("SECRET_SENTINEL");
			await delay(60);
			console.log("released");
		});
		if (mode === "startup") throw new Error("SECRET_SENTINEL");
		if (mode === "late") {
			console.log("building");
			await delay(200);
		}
		return { ready: true };
	}),
});
