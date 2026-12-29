import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/audits")({
	get: createRoute({
		input: { query: z.object({ page: z.coerce.number().default(1) }) },
		responses: { ok: { status: 200, schema: z.object({ count: z.number() }) } },
		run: ({ ctx, input }) => {
			const { page, openedAt }: { page: string; openedAt: Date } = ctx.auditScope;
			return { type: "ok", data: { count: Number(page) * input.query.page + openedAt.getTime() } };
		},
	}),
});
