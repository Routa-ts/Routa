import { strict as assert } from "node:assert";
import { startServer } from "@routa-ts/core/node";
import { app } from "../.routa/app.gen.js";
import { entered, events, reported, trace, unblock } from "./probe.js";
import { logger } from "./routa.js";

// Importing the definition runs neither the loader nor a factory.
assert.equal(trace.length, 0);

// The first instance gets no graceful period. The second keeps the configured budget.
const first = startServer({
	...app,
	config: { ...app.config, lifecycle: { shutdownTimeoutMs: 0 } },
});
const firstUrl = `http://127.0.0.1:${(await first.started).port}/work`;
const second = startServer(app);
const secondUrl = `http://127.0.0.1:${(await second.started).port}/work`;
assert.deepEqual(trace, ["environment", "open live-1", "environment", "open live-2"]);

// Neither a lost connection nor an expired budget releases services a handler still uses.
const client = new AbortController();
const request = fetch(`${firstUrl}?hold=true`, { signal: client.signal });
await entered.wait;
client.abort();
await assert.rejects(request, { name: "AbortError" });
const report = await first.shutdown();
assert.equal(report.outcome, "deadlineExceeded");
assert.equal(report.pending.requestExecution, 1);
assert.equal(first.state, "stopping");
assert.equal(trace.at(-1), "request live-1");

// The other instance keeps serving.
assert.equal(second.state, "running");
assert.deepEqual(await (await fetch(secondUrl)).json(), { value: "live-2" });
assert.deepEqual(trace.slice(-2), ["request live-2", "release live-2"]);
unblock.open();
assert.equal((await first.closed).pending.requestExecution, 0);
assert.deepEqual(trace.slice(-3), ["aborted true", "release live-1", "close live-1"]);
assert.deepEqual(reported, []);

// A failing request is reported once and leaves its instance running.
const failed = await fetch(secondUrl, { method: "POST" });
assert.equal(failed.status, 500);
assert.doesNotMatch(await failed.text(), /private failure/);
assert.deepEqual(reported, ["unexpected_failure"]);
assert.equal(second.state, "running");

// A failing cleanup is in the report and the logger's events, never in onRequestError.
const final = await second.shutdown();
assert.equal(final.outcome, "completed");
assert.deepEqual(final.failures, [{ code: "cleanupFailed", phase: "applicationCleanup" }]);
assert.ok(events.includes("api.failed"));
assert.deepEqual(reported, ["unexpected_failure"]);
assert.equal(trace.at(-1), "close live-2");
assert.equal(trace.filter((entry) => entry.startsWith("close")).length, 2);

// Both instances have stopped and the application's logger still works.
logger.info("owner.finished", "Both instances stopped.");
assert.equal(events.at(-1), "owner.finished");
console.log(trace.join(" -> "));
