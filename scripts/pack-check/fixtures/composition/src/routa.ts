import { createLogger, createRouta, defineServices } from "@routa-ts/core";
import { events, reported, trace } from "./probe.js";

export async function loadEnv() {
	trace.push("environment");
	return { region: "live" };
}

export interface AppServices {
	label: string;
}
const defineAppServices = defineServices<AppServices>();

// The application owns this logger. No instance may close it.
export const logger = createLogger({ sink: ({ event }) => void events.push(event) });

let instances = 0;
export default createRouta({
	port: 0,
	env: loadEnv,
	logger,
	lifecycle: { shutdownTimeoutMs: 5000 },
	onRequestError: (_error, { code }) => void reported.push(code),
	services: defineAppServices(({ env, onCleanup }) => {
		const label = `${env.region}-${++instances}`;
		trace.push(`open ${label}`);
		onCleanup(() => {
			trace.push(`close ${label}`);
			// Only the second instance of a process fails, so routa start still stops cleanly.
			if (label === "live-2") throw new Error("private cleanup");
		});
		return { label };
	}),
});
