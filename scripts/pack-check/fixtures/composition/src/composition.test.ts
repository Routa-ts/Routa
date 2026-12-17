import { afterEach, expect, it, vi } from "vitest";
import { createTestApp } from "../.routa/testing.gen.js";
import { gate, trace } from "./probe.js";
import config from "./routa.js";

afterEach(() => void vi.useRealTimers());

it("replaces the environment and every factory, then drains without a deadline", async () => {
	const entered = gate();
	const cleanup = gate();
	const signalHandlers = () => [process.listeners("SIGTERM"), process.listeners("SIGINT")];
	const originalHandlers = signalHandlers();
	let signal: AbortSignal | undefined;
	const app = await createTestApp({
		env: { region: "test" },
		services: ({ env, onCleanup }) => {
			onCleanup(() => {
				trace.push("application");
				throw new Error("release failed");
			});
			return { label: env.region };
		},
		routes: {
			"/work": {
				services: ({ ctx, onCleanup }) => {
					signal = ctx.signal;
					onCleanup(async () => {
						entered.open();
						await cleanup.wait;
						trace.push("request");
					});
					return { value: `${ctx.services.label}-replacement` };
				},
			},
		},
	});

	const request = app.request("/work");
	await entered.wait;
	expect(signalHandlers()).toEqual(originalHandlers);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const disposal = app.dispose();
	let disposed = false;
	const settled = () => void (disposed = true);
	disposal.then(settled, settled);
	expect(app.dispose()).toBe(disposal);
	await expect(app.request("/work")).rejects.toThrow(/disposed/);
	// The production budget passes many times over, and disposal still waits for the request.
	await vi.advanceTimersByTimeAsync(10 * config.lifecycle.shutdownTimeoutMs);
	expect(disposed).toBe(false);
	expect(signalHandlers()).toEqual(originalHandlers);
	expect(signal?.aborted).toBe(false);
	// The production loader and factories never ran.
	expect(trace).toEqual([]);
	// Real timers again, so the request and disposal below cannot wait on a fake clock.
	vi.useRealTimers();

	cleanup.open();
	expect(await (await request).json()).toEqual({ value: "test-replacement" });
	await expect(disposal).rejects.toThrow(AggregateError);
	expect(app.dispose()).toBe(disposal);
	expect(trace).toEqual(["request", "application"]);
	expect(signalHandlers()).toEqual(originalHandlers);
	expect(signal?.aborted).toBe(false);
});
