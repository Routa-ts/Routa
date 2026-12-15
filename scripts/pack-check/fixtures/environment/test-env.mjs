import assert from "node:assert/strict";
import { createTestApp } from "./dist/.routa/testing.gen.js";

if (process.env.ROUTA_SAMPLE_COUNT === undefined) {
	await assert.rejects(createTestApp({ env: { ROUTA_SAMPLE_COUNT: 5 } }), /ROUTA_SAMPLE_COUNT/);
} else {
	const app = await createTestApp({ env: { ROUTA_SAMPLE_COUNT: 5 } });
	try {
		assert.deepEqual(await (await app.request("/settings")).json(), { count: 5, imported: 7 });
	} finally {
		await app.dispose();
	}
}
