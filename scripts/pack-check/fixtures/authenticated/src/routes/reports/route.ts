import {
	createAuthorizationMiddleware,
	createRoute,
	createRouteRoot,
	defineServices,
	requireAuth,
} from "@routa-ts/core";
import { z } from "zod";

// The application owns this policy service; the guard depends only on its interface.
export interface ReportAccess {
	reportAccess: { mayRead(actorId: string): Promise<boolean> };
}

const defineReportAuthorization = createAuthorizationMiddleware<ReportAccess>();

// Hide reports from principals that may not read them.
const mayRead = defineReportAuthorization({
	action: "reports.read",
	requiresServices: ["reportAccess"],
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
	check: ({ ctx }) => ctx.services.reportAccess.mayRead(ctx.auth.principal.id),
});

export default createRouteRoot("/reports")({
	services: defineServices<ReportAccess>()(() => ({
		reportAccess: { mayRead: async (actorId) => actorId === "usr_1" },
	})),
	middleware: [requireAuth(), mayRead],
	get: createRoute({
		responses: { ready: { status: 204 } },
		run: () => ({ type: "ready" }),
	}),
});
