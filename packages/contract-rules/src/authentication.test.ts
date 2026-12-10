import { describe, expect, it } from "vite-plus/test";
import {
	authenticationOutcomes,
	isRealm,
	isSchemeName,
	operationAuthenticationOutcomes,
} from "./authentication.js";

describe("authentication outcomes", () => {
	it("gives each outcome a problem type named after it, and challenges only on 401", () => {
		for (const [name, outcome] of Object.entries(authenticationOutcomes)) {
			const slug = name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
			expect(outcome.type).toBe(`https://routa-ts.dev/problems/${slug}`);
			expect(outcome.challenge).toBe(outcome.status === 401);
		}
	});

	it("selects the outcomes an operation can answer", () => {
		const outcomes = (
			guarded: boolean,
			multipleCredentials: "priority" | "reject",
			allowedSchemes: number,
		) => operationAuthenticationOutcomes({ guarded, multipleCredentials, allowedSchemes });

		expect(outcomes(false, "priority", 2)).toEqual(["authenticationFailed"]);
		expect(outcomes(true, "priority", 2)).toEqual([
			"authenticationFailed",
			"authenticationRequired",
		]);
		expect(outcomes(false, "reject", 1)).toEqual(["authenticationFailed"]);
		expect(outcomes(true, "reject", 2)).toEqual([
			"authenticationFailed",
			"authenticationRequired",
			"ambiguousCredentials",
		]);
	});
});

describe("scheme grammars", () => {
	it("accepts scheme names that start with a letter and use OpenAPI component key characters", () => {
		expect(["userToken", "a.b-c_1"].filter(isSchemeName)).toEqual(["userToken", "a.b-c_1"]);
		expect(["", "1token", "user token", "user/token"].filter(isSchemeName)).toEqual([]);
	});

	it("accepts realms of printable ASCII without quotes or backslashes", () => {
		expect(["api", "my api!"].filter(isRealm)).toEqual(["api", "my api!"]);
		expect(["", 'a"b', "a\\b", "é", "a\nb"].filter(isRealm)).toEqual([]);
	});
});
