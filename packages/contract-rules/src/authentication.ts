/**
 * The authentication outcomes Routa owns, in the order OpenAPI documents them. Each answers with
 * a problem body of its `type`, `title`, and `status`; `challenge` outcomes also carry a
 * `WWW-Authenticate` header naming the schemes to retry with.
 */
export const authenticationOutcomes = {
	authenticationFailed: {
		status: 401,
		type: "https://routa-ts.dev/problems/authentication-failed",
		title: "Authentication failed",
		description:
			"Authentication failed: the request presented a credential that is malformed, unsupported, or rejected.",
		challenge: true,
	},
	authenticationRequired: {
		status: 401,
		type: "https://routa-ts.dev/problems/authentication-required",
		title: "Authentication required",
		description: "Authentication is required: the request presented no credential.",
		challenge: true,
	},
	// No challenge applies: the client holds credentials and must send only one.
	ambiguousCredentials: {
		status: 400,
		type: "https://routa-ts.dev/problems/ambiguous-credentials",
		title: "Ambiguous credentials",
		description:
			"Ambiguous credentials: the request presented credentials of more than one scheme the operation accepts.",
		challenge: false,
	},
} as const;

export type AuthenticationOutcomeName = keyof typeof authenticationOutcomes;

/** The facts about one operation of an application that configures authentication. */
export type OperationAuthentication = {
	/** Whether a `requireAuth` guard is in the operation's middleware chain. */
	readonly guarded: boolean;
	readonly multipleCredentials: "priority" | "reject";
	/** How many schemes the operation accepts. */
	readonly allowedSchemes: number;
};

/**
 * The authentication outcomes an operation can answer, in table order: `authenticationFailed`
 * everywhere, `authenticationRequired` behind a `requireAuth` guard, and `ambiguousCredentials`
 * in strict multiple-credential mode where more than one scheme is accepted.
 */
export function operationAuthenticationOutcomes(
	operation: OperationAuthentication,
): AuthenticationOutcomeName[] {
	return [
		"authenticationFailed",
		...(operation.guarded ? (["authenticationRequired"] as const) : []),
		...(operation.multipleCredentials === "reject" && operation.allowedSchemes > 1
			? (["ambiguousCredentials"] as const)
			: []),
	];
}

/** The auth-scheme each built-in credential scheme's challenges name. A custom scheme names its own. */
export const challengeSchemes = {
	bearer: "Bearer",
	apiKey: "ApiKey",
	sessionCookie: "Session",
} as const;

// Scheme names are OpenAPI security scheme keys, so they follow the component key rule. A leading
// letter also keeps names out of JavaScript's integer-key ordering, so scheme order is the same in
// source, at runtime, and in generated metadata.
const schemeName = /^[a-zA-Z][a-zA-Z0-9.\-_]*$/;

/** Whether `name` can name a credential scheme. */
export function isSchemeName(name: string): boolean {
	return schemeName.test(name);
}

/** Printable ASCII without `"` or `\`, so a realm never needs escaping in a quoted string. */
const realm = /^[\x20\x21\x23-\x5b\x5d-\x7e]+$/;

/** Whether `value` can be a challenge realm. */
export function isRealm(value: string): boolean {
	return realm.test(value);
}
