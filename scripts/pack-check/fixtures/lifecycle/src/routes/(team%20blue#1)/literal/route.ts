import { createRoute, createRouteRoot } from "@routa-ts/core";

export default createRouteRoot("/literal")({
	get: createRoute({
		responses: { done: { status: 204 } },
		run: () => ({ type: "done" }),
	}),
});
