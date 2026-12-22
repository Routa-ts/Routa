import { strict as assert } from "node:assert";
import { startServer } from "@routa-ts/core/node";
import { app } from "../.routa/app.gen.js";

const handlers = () =>
	(["SIGTERM", "SIGINT", "uncaughtException", "unhandledRejection"] as const).map((name) =>
		process.listeners(name),
	);
const original = handlers();
const server = startServer({ ...app, config: { ...app.config, port: 0 } });
try {
	const { port } = await server.started;
	assert.deepEqual(handlers(), original);
	const response = await fetch(`http://127.0.0.1:${port}/status`);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ok: true });
	console.log(import.meta.resolve("@routa-ts/core/node"), response.status);
} finally {
	const report = await server.shutdown();
	assert.equal(report.outcome, "completed");
	assert.equal(report.failureCount, 0);
	assert.equal(report, await server.closed);
}

// The parent bounds this process even if the runtime never reaches its deadline.
let entered!: () => void;
let finish!: () => void;
const loading = new Promise<void>((resolve) => {
	entered = resolve;
});
const gate = new Promise<void>((resolve) => {
	finish = resolve;
});
const interrupted = startServer({
	...app,
	config: {
		...app.config,
		logger: false,
		lifecycle: { shutdownTimeoutMs: 20 },
		env: async () => {
			entered();
			await gate;
			return {};
		},
	},
});
await loading;
const deadline = await interrupted.shutdown();
assert.equal(deadline.outcome, "deadlineExceeded");
assert.equal(deadline.pending.initialization, 1);
assert.equal(interrupted.state, "stopping");
finish();
assert.equal((await interrupted.closed).pending.initialization, 0);
assert.deepEqual(handlers(), original);
console.log("Node lifecycle completed without process ownership.");
