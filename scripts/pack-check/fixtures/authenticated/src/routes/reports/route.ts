import {
	createAuthorizationMiddleware,
	createRoute,
	createRouteRoot,
	requireAuth,
} from "@routa-ts/core";
import { z } from "zod";

// Hide reports from principals that may not read them.
const mayRead = createAuthorizationMiddleware({
	action: "reports.read",
	denial: {
		rejects: {
			reportNotFound: {
				status: 404,
				schema: z.object({ owner: z.string(), message: z.string() }),
				headers: z.object({ "cache-control": z.string() }),
			},
		},
		result: ({ ctx }) => ({
			type: "reportNotFound",
			data: { owner: ctx.auth.principal.id, message: "Not found" },
			headers: { "cache-control": "no-store" },
		}),
	},
	check: async ({ ctx }) => ctx.auth.principal.type === "user",
});

export default createRouteRoot("/reports")({
	get: createRoute({
		middleware: [requireAuth(), mayRead],
		responses: { ready: { status: 204 } },
		run: () => ({ type: "ready" }),
	}),
});
