import { startServer } from "@routa-ts/core/node";
import { app } from "../.routa/app.gen.js";

// A custom executable owns its own shutdown trigger. This one makes a single request.
const server = startServer({ ...app, config: { ...app.config, port: 0 } });
try {
	const { port } = await server.started;
	const response = await fetch(`http://127.0.0.1:${port}/status`);
	console.log(response.status, await response.text());
} finally {
	const report = await server.shutdown();
	console.log(report.outcome, report.failureCount);
	if (report.outcome === "deadlineExceeded") await server.closed;
}
