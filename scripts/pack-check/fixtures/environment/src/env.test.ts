import { expect, it } from "vitest";
import { createTestApp } from "../.routa/testing.gen.js";

it("fails at import time without the variable and injects env into the test app", async () => {
	if (process.env.ROUTA_SAMPLE_COUNT === undefined) {
		await expect(createTestApp({ env: { ROUTA_SAMPLE_COUNT: 5 } })).rejects.toThrow(
			/ROUTA_SAMPLE_COUNT/,
		);
		return;
	}
	const app = await createTestApp({ env: { ROUTA_SAMPLE_COUNT: 5 } });
	try {
		expect(await (await app.request("/settings")).json()).toEqual({ count: 5, imported: 7 });
	} finally {
		await app.dispose();
	}
});
