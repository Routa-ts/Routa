import { strict as assert } from "node:assert";
import { startServer } from "@routa-ts/core/node";
import { app } from "../.routa/app.gen.js";
import { events, failingCleanups, held, reported, trace } from "./probe.js";
import { logger } from "./routa.js";

// Importing the definition runs neither the loader nor a factory.
assert.equal(trace.length, 0);

// The first instance gets no graceful period. The second keeps the configured budget.
const first = startServer({
	...app,
	config: { ...app.config, lifecycle: { shutdownTimeoutMs: 0 } },
});
const firstUrl = `http://127.0.0.1:${(await first.started).port}/work`;
// Only the second instance fails its application cleanup.
failingCleanups.add("live-2");
const second = startServer(app);
const secondUrl = `http://127.0.0.1:${(await second.started).port}/work`;
assert.deepEqual(trace, ["environment", "open live-1", "environment", "open live-2"]);

// Each instance holds one request.
const client = new AbortController();
const lost = fetch(`${firstUrl}?hold=first`, { signal: client.signal });
await held.first.entered.wait;
const kept = fetch(`${secondUrl}?hold=second`);
await held.second.entered.wait;

// After the client gives up, an expired budget still keeps the services its handler uses.
client.abort();
await assert.rejects(lost, { name: "AbortError" });
const report = await first.shutdown();
assert.equal(report.outcome, "deadlineExceeded");
assert.equal(report.pending.requestExecution, 1);
assert.equal(first.state, "stopping");
assert.deepEqual(trace.slice(-2), ["request live-1", "request live-2"]);

// The other instance keeps its held request uncancelled and serves new ones.
assert.equal(second.state, "running");
assert.deepEqual(await (await fetch(secondUrl)).json(), { value: "live-2" });
held.second.unblock.open();
assert.deepEqual(await (await kept).json(), { value: "live-2" });
assert.deepEqual(trace.slice(-2), ["second aborted false", "release live-2"]);

held.first.unblock.open();
assert.equal((await first.closed).pending.requestExecution, 0);
assert.deepEqual(trace.slice(-3), ["first aborted true", "release live-1", "close live-1"]);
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
assert.deepEqual(
	events.filter(({ event }) => event === "api.failed").map(({ data }) => data),
	[{ code: "cleanupFailed", phase: "applicationCleanup" }],
);
assert.doesNotMatch(JSON.stringify([events, final]), /private/);
assert.deepEqual(reported, ["unexpected_failure"]);
assert.equal(trace.at(-1), "close live-2");
assert.equal(trace.filter((entry) => entry.startsWith("close")).length, 2);

// Both instances have stopped and the application's logger still works.
logger.info("owner.finished", "Both instances stopped.");
assert.equal(events.at(-1)?.event, "owner.finished");
console.log(trace.join(" -> "));
