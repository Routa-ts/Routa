import { setTimeout as delay } from "node:timers/promises";
import { createRoute, createRouteRoot, requireAuth } from "@routa-ts/core";
import { z } from "zod";

// A flat route nested in folders: `admin/reports.ts` maps to `/admin/reports`.
// It inherits the global context, `(private)` authentication requirement, and `admin` middleware.
const route = createRouteRoot("/admin/reports");

export default route({
	get: createRoute({
		// Report exports run from scripts, so this method accepts only an account's Bearer token.
		middleware: [requireAuth({ schemes: ["accountToken"] })],
		responses: {
			success: {
				status: 200,
				schema: z.object({
					actorId: z.string(),
					role: z.literal("owner"),
				}),
			},
		},
		run: async ({ ctx }) => {
			// Stands in for a slow query. A startServer executable cancels it at the shutdown deadline.
			await delay(25, undefined, { signal: ctx.signal });

			return {
				type: "success",
				data: {
					actorId: ctx.auth.principal.id,
					role: ctx.admin.role,
				},
			};
		},
	}),
});
