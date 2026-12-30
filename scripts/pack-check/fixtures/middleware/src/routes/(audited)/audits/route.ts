import { createRoute, createRouteRoot } from "@routa-ts/core";
import { z } from "zod";

export default createRouteRoot("/audits")({
	get: createRoute({
		responses: { ok: { status: 200, schema: z.object({ count: z.number() }) } },
		run: () => ({ type: "ok", data: { count: 2 } }),
	}),
});
