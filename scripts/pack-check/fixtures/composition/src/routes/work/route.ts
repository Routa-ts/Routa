import { createRoute, createRouteRoot, defineServices } from "@routa-ts/core";
import { z } from "zod";
import { held, trace } from "../../probe.js";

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
		input: { query: z.object({ hold: z.enum(["first", "second"]).optional() }) },
		responses: { success: { status: 200, schema: z.object({ value: z.string() }) } },
		run: async ({ ctx, input }) => {
			const { hold } = input.query;
			if (hold) {
				held[hold].entered.open();
				// Ignores cancellation, so the instance must keep its services past the deadline.
				await held[hold].unblock.wait;
				trace.push(`${hold} aborted ${ctx.signal.aborted}`);
			}
			return { type: "success", data: { value: ctx.services.value } };
		},
	}),
	post: createRoute({
		responses: { done: { status: 204 } },
		run: () => {
			throw new Error("private failure");
		},
	}),
});
