import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";
import { entered, release, trace } from "../../probe.js";

export interface WorkServices {
	value: string;
}
const defineWorkServices = defineServices<WorkServices>();

export default createRouteRoot("/work")({
	services: defineWorkServices(({ ctx, onCleanup }) => {
		const value = ctx.services.label;
		trace.push(`request ${value}`);
		onCleanup(() => void trace.push(`release ${value}`));
		return { value };
	}),
	get: createRoute({
		responses: { success: { status: 200, schema: z.object({ value: z.string() }) } },
		run: async ({ ctx }) => {
			const { value } = ctx.services;
			if (value === "live-1") {
				entered.open();
				// Ignores cancellation, so the instance must keep its services past the deadline.
				await release.wait;
				trace.push(`aborted ${ctx.signal.aborted}`);
			}
			return { type: "success", data: { value } };
		},
	}),
	post: createRoute({
		responses: { done: { status: 204 } },
		run: () => {
			throw new Error("private failure");
		},
	}),
});
