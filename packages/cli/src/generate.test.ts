import type * as nodeFs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vite-plus/test";
import { writeGeneratedState } from "./generate.js";

const failing = vi.hoisted(() => ({ file: "" }));

vi.mock("node:fs", async (importOriginal) => {
	const fs = await importOriginal<typeof nodeFs>();
	return {
		...fs,
		// Fails once, leaving part of the file behind, as a full disk does.
		writeFileSync: (...args: Parameters<typeof fs.writeFileSync>) => {
			if (failing.file && String(args[0]).endsWith(failing.file)) {
				failing.file = "";
				fs.writeFileSync(args[0], "partial");
				throw Object.assign(new Error("EFBIG: file too large"), { code: "EFBIG" });
			}
			return fs.writeFileSync(...args);
		},
	};
});

it("rolls back a generated file whose write fails partway", () => {
	const cwd = mkdtempSync(join(tmpdir(), "routa-generate-"));
	mkdirSync(join(cwd, ".routa"));
	writeFileSync(join(cwd, ".routa/app.gen.ts"), "previous");
	failing.file = "app.gen.ts";
	expect(() => writeGeneratedState(cwd, [], undefined, undefined, undefined)).toThrow("EFBIG");
	expect(readFileSync(join(cwd, ".routa/app.gen.ts"), "utf8")).toBe("previous");
	expect(existsSync(join(cwd, ".routa/routes.gen.ts"))).toBe(false);

	failing.file = "routes.gen.ts";
	expect(() => writeGeneratedState(cwd, [], undefined, undefined, undefined)).toThrow("EFBIG");
	expect(existsSync(join(cwd, ".routa/routes.gen.ts"))).toBe(false);
});
