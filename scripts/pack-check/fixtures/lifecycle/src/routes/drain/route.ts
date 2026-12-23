import { createRoute, createRouteRoot } from "@routa-ts/core";
import { setTimeout as delay } from "node:timers/promises";

if (process.env.PROBE === "route") throw new Error("SECRET_SENTINEL");

export default createRouteRoot("/drain")({
	get: createRoute({
		responses: { done: { status: 204 } },
		run: async () => {
			console.log("admitted");
			await delay(200);
			console.log("finished");
			return { type: "done" };
		},
	}),
});
