import { z } from "zod";

export const AuditScope = z.object({
	page: z.string().min(1),
	openedAt: z.coerce.date(),
});
