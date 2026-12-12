import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";
import { importedCount } from "../../plain.js";

export default createRouteRoot("/settings")({
	get: createRoute({
		responses: {
			ok: { status: 200, schema: z.object({ count: z.number(), imported: z.number() }) },
		},
		run: ({ ctx }) => {
			const count: number = ctx.env.ROUTA_SAMPLE_COUNT;
			const optional: string | undefined = ctx.env.ROUTA_SAMPLE_LABEL;
			// @ts-expect-error the provider coerced this to a number
			const raw: string = ctx.env.ROUTA_SAMPLE_COUNT;
			return { type: "ok", data: { count, imported: importedCount() } };
		},
	}),
});
