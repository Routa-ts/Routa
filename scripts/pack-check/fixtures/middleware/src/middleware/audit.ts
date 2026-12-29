import { createMiddleware } from "@routa-ts/core";
import { z } from "zod";
import { AuditScope } from "../schemas/audit.js";

const permissions = ["audits.read"] as const;

/** Rejects a request for closed audits, so a response shows whether the folder ran it. */
export const audit = createMiddleware({
	input: {
		headers: z.object({ "x-audit": z.string().optional() }),
		query: z.object({ page: z.string() }),
	},
	openapi: { permissions },
	provides: { auditScope: AuditScope },
	rejects: { closed: { status: 410, schema: z.object({ message: z.string() }) } },
	run: ({ input, next }) =>
		input.headers["x-audit"] === "closed"
			? { type: "closed", data: { message: "Audits are closed." } }
			: next({ auditScope: { page: input.query.page, openedAt: new Date(0) } }),
});
