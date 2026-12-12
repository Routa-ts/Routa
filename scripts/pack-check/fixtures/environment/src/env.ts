import { z } from "zod";

export const settings = z
	.object({
		ROUTA_SAMPLE_COUNT: z.coerce.number().int().positive(),
		ROUTA_SAMPLE_LABEL: z.string().optional(),
	})
	.parse(process.env);

export async function loadEnv() {
	if (process.env.ROUTA_SAMPLE_THROW) throw new Error(process.env.ROUTA_SAMPLE_THROW);
	return settings;
}
