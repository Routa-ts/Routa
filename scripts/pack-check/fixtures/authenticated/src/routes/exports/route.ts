import {
	authorizationDenied,
	authorizationDeniedHead,
	createAuthorizationMiddleware,
	createMiddleware,
	createRoute,
	createRouteRoot,
	requireAuth,
} from "@routa-ts/core";

const mayExport = createAuthorizationMiddleware({
	action: "exports.read",
	check: ({ ctx }) => {
		const kind: "user" | "service" = ctx.auth.principal.type;
		return kind === "user";
	},
});

const activeUser = createMiddleware({
	requiresPrincipal: true,
	rejects: authorizationDenied.rejects,
	run: ({ ctx, next }) => (ctx.auth.principal.id === "usr_1" ? next() : authorizationDenied.result),
});

export default createRouteRoot("/exports")({
	get: createRoute({
		middleware: [requireAuth(), mayExport, activeUser],
		responses: { ready: { status: 204 } },
		run: () => ({ type: "ready" }),
	}),
	head: createRoute({
		middleware: [
			requireAuth(),
			createAuthorizationMiddleware({
				denial: authorizationDeniedHead,
				check: ({ ctx }) => ctx.auth.principal.type === "user",
			}),
		],
		responses: { ready: { status: 204 } },
		run: () => ({ type: "ready" }),
	}),
});
