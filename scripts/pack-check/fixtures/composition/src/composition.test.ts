import { expect, it } from "vitest";
import { createTestApp } from "../.routa/testing.gen.js";
import { gate, trace } from "./probe.js";

it("replaces the environment and every factory, then drains without a deadline", async () => {
	const entered = gate();
	const cleanup = gate();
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
	const disposal = app.dispose();
	expect(app.dispose()).toBe(disposal);
	await expect(app.request("/work")).rejects.toThrow(/disposed/);
	// The production loader and factories never ran, and disposal still waits for the request.
	expect(trace).toEqual([]);

	cleanup.open();
	expect(await (await request).json()).toEqual({ value: "test-replacement" });
	await expect(disposal).rejects.toThrow(AggregateError);
	expect(app.dispose()).toBe(disposal);
	expect(trace).toEqual(["request", "application"]);
});
