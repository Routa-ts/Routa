import { startServer } from "@routa-ts/core/node";
import { app } from "../.routa/app.gen.js";

const server = startServer(app);
const stop = () => {
	void server.shutdown();
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// Pending promises alone cannot keep Node alive to receive signals during startup.
setInterval(() => {}, 2_147_483_647);
// A fatal listener failure also starts shutdown. This executable owns exit policy.
const report = await server.shutdownReport;
if (report.outcome === "deadlineExceeded" || report.failureCount > 0) {
	console.error(report);
	process.exit(1);
}
process.exit(0);
