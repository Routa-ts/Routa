import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import {
	type AuthenticationOutcomeName,
	authenticationOutcomes,
	challengeSchemes,
	isRealm,
	isSchemeName,
	operationAuthenticationOutcomes,
} from "@routa-ts/contract-rules";
import {
	coreCall,
	coreExportName,
	objectLiteral,
	propertyName,
	resolveImportFile,
	unwrapExpression,
} from "./ast.js";
import {
	boundDeclaration,
	defaultExportModules,
	defaultExportValue,
	importedPackage,
	isPackageSpecifier,
	localBinding,
	type ModuleExport,
	moduleExports,
	namespaceModule,
	parseTypeScriptFile,
} from "./declarations.js";
import type { Diagnostic, MiddlewareMetadata } from "./project.js";
import { routaConfigMember, spreadObject } from "./services.js";
import * as ts from "./typescript.js";

/**
 * The one request value a custom scheme reads: a header, as written, with an optional
 * `Authorization` auth-scheme, or a cookie.
 */
export type CustomTransportMetadata = { header: string; scheme?: string } | { cookie: string };

/** A custom scheme's public OpenAPI Security Scheme, as written. */
export type CustomOpenApiMetadata =
	| { type: "http"; scheme: string; bearerFormat?: string; description?: string }
	| { type: "apiKey"; in: "header" | "cookie"; name: string; description?: string }
	| { type: "mutualTLS"; description?: string };

/** One credential scheme `src/routa.ts` declares, read from source. */
export type AuthenticationSchemeMetadata = {
	name: string;
	/** The static challenge realm, when the scheme overrides it. */
	realm?: string;
} & (
	| { kind: "bearer" }
	| {
			kind: "apiKey";
			/** As written; HTTP compares header names case-insensitively. */ header: string;
	  }
	| { kind: "sessionCookie"; cookie: string }
	| {
			kind: "custom";
			transport: CustomTransportMetadata;
			/** The challenge auth-scheme, when the scheme overrides its name. */
			challengeScheme?: string;
			openapi: CustomOpenApiMetadata;
	  }
);

/** The application's authentication contract facts. */
export type AuthenticationMetadata = {
	/** In priority order, which is declaration order unless `priority` sets it. */
	schemes: AuthenticationSchemeMetadata[];
	multipleCredentials: "priority" | "reject";
};

/** What a `requireAuth` guard contributes to a middleware chain's metadata. */
export type AuthenticationRequirementMetadata = {
	/** The schemes the guard allows, resolved against the configured ones. */
	schemes: string[];
};

const configFile = "src/routa.ts";
/** RFC 9110 `token`, the grammar of header names and, in RFC 6265, of cookie names. */
const tokenNamePattern = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

type SchemeKind = AuthenticationSchemeMetadata["kind"];

/** Each kind's constructor, and the auth-scheme its challenges name: for custom, the scheme name. */
const kinds: Record<SchemeKind, { call: string; challenge?: string; article: string }> = {
	bearer: { call: "bearer", challenge: challengeSchemes.bearer, article: "A" },
	apiKey: { call: "apiKey", challenge: challengeSchemes.apiKey, article: "An" },
	sessionCookie: { call: "sessionCookie", challenge: challengeSchemes.sessionCookie, article: "A" },
	custom: { call: "custom", article: "A" },
};

/**
 * Reads the `authentication` field of the `createRouta` config in `src/routa.ts` without
 * executing it. Scheme names, descriptor kinds, and challenge overrides are contract facts, so a
 * declaration Routa cannot read is an error, not an empty contract.
 *
 * @returns The scheme facts when authentication is declared and readable, and diagnostics
 */
export function applicationAuthentication(
	cwd: string,
	parser: ts.SourceFileParser,
): {
	authentication?: AuthenticationMetadata;
	diagnostics: Diagnostic[];
	warnings: Diagnostic[];
} {
	if (!existsSync(join(cwd, configFile))) {
		return { diagnostics: [], warnings: [] };
	}

	const { declaration, hidden } = routaConfigMember(cwd, parser, "authentication");
	// Like services: a config Routa cannot read may only hold tuning values, so this is no error.
	// Startup still rejects authentication that routa generate could not read.
	const warnings: Diagnostic[] =
		hidden.length > 0
			? [
					{
						code: "ROUTA_AUTH_SPREAD_UNRESOLVED",
						severity: "warning",
						message: `The createRouta config in ${configFile} has a spread, computed key, or config argument that cannot be statically read, so authentication inside it cannot be read.`,
						file: configFile,
						suggestion:
							"Declare authentication as a visible member of the createRouta object, after any spread, or spread a const object literal. Startup rejects authentication that routa generate could not read.",
					},
				]
			: [];

	if (!declaration) {
		return { diagnostics: [], warnings };
	}

	const diagnostics: Diagnostic[] = [];
	const report = (code: string, message: string, suggestion: string, file = declaration.file) =>
		diagnostics.push({ code, severity: "error", message, file, suggestion });
	const unresolved = (message: string, file?: string) =>
		report(
			"ROUTA_AUTH_CONFIG_UNRESOLVED",
			message,
			"Write authentication as an object literal in createRouta, with a plain key for each scheme and a bearer({ ... }) call, or a const bound to one, as its value. routa generate reads these contract facts without running src/routa.ts.",
			file,
		);
	const config = readObject(cwd, declaration.file, declaration.node, parser);

	if (!config || hasUnreadableMember(config.object)) {
		unresolved(`The authentication config in ${configFile} cannot be statically read.`);
		return { diagnostics, warnings };
	}

	if (!memberNode(config.object, "principal")) {
		report(
			"ROUTA_AUTH_CONFIG_INVALID",
			`The authentication config in ${configFile} declares no principal schema.`,
			"Add principal: a Zod schema whose output has string id and type fields.",
			config.file,
		);
	}

	const schemesNode = memberNode(config.object, "schemes");
	const schemes = schemesNode && readObject(cwd, config.file, schemesNode, parser);

	if (!schemes || hasUnreadableMember(schemes.object)) {
		unresolved(
			`The authentication schemes in ${configFile} cannot be statically read.`,
			config.file,
		);
		return { diagnostics, warnings };
	}

	const metadata: AuthenticationSchemeMetadata[] = [];
	const names: string[] = [];

	for (const property of schemes.object.properties) {
		// hasUnreadableMember already rejected every other member kind.
		const member = property as ts.PropertyAssignment | ts.ShorthandPropertyAssignment;
		const name = propertyName(member.name) as string;
		names.push(name);

		if (!isSchemeName(name)) {
			report(
				"ROUTA_AUTH_CONFIG_INVALID",
				`Authentication scheme name "${name}" must start with a letter and use only letters, digits, ".", "-", and "_".`,
				"Rename the scheme. Its name is the OpenAPI security scheme key.",
				schemes.file,
			);
			continue;
		}

		const value = memberNode(schemes.object, name) as ts.Expression;
		const descriptor = schemeDescriptor(cwd, schemes.file, value, parser);

		if (!descriptor) {
			unresolved(
				`Authentication scheme "${name}" in ${configFile} is not a statically readable bearer(), apiKey(), sessionCookie(), or custom() call.`,
				schemes.file,
			);
			continue;
		}

		const transport = schemeTransport(descriptor.kind, descriptor.options);

		if ("problem" in transport) {
			report(
				transport.code,
				`Authentication scheme "${name}" ${transport.problem}`,
				transport.suggestion,
				descriptor.file,
			);
			continue;
		}

		const challenge = schemeChallenge(descriptor.kind, descriptor.options);

		if ("problem" in challenge) {
			report(
				"ROUTA_AUTH_CHALLENGE_INVALID",
				`Authentication scheme "${name}" ${challenge.problem}`,
				descriptor.kind === "custom"
					? 'Write the override as a literal, such as challenge: { scheme: "Basic", realm: "api" }, with an auth-scheme token and a realm of printable ASCII without " or \\.'
					: 'Write the override as a literal, such as challenge: { realm: "api" }, with printable ASCII and no " or \\.',
				descriptor.file,
			);
			continue;
		}

		const openapi: CustomOpenApiMetadata | SchemeProblem | undefined =
			transport.kind === "custom"
				? customOpenApi(descriptor.options, transport.transport)
				: undefined;

		if (openapi && "problem" in openapi) {
			report(
				openapi.code,
				`Authentication scheme "${name}" ${openapi.problem}`,
				openapi.suggestion,
				descriptor.file,
			);
			continue;
		}

		const scheme = {
			name,
			...transport,
			...(challenge.scheme === undefined ? {} : { challengeScheme: challenge.scheme }),
			...(challenge.realm === undefined ? {} : { realm: challenge.realm }),
			...(openapi && { openapi }),
		} as AuthenticationSchemeMetadata;
		const overlap = transportOverlap(scheme, metadata);

		if (overlap) {
			report("ROUTA_AUTH_TRANSPORT_OVERLAP", overlap.message, overlap.suggestion, schemes.file);
			continue;
		}

		metadata.push(scheme);
	}

	if (schemes.object.properties.length === 0) {
		report(
			"ROUTA_AUTH_CONFIG_INVALID",
			`The authentication config in ${configFile} declares no credential schemes.`,
			"Declare a scheme, such as schemes: { userToken: bearer({ authenticate }) }.",
			schemes.file,
		);
	}

	const priority = schemePriority(config.object, names);
	const multipleCredentials = multipleCredentialsMode(config.object);

	for (const problem of [...priority.problems, ...multipleCredentials.problems]) {
		report(problem.code, problem.message, problem.suggestion, config.file);
	}

	return diagnostics.length > 0
		? { diagnostics, warnings }
		: {
				authentication: {
					schemes: priority.order.map((name) => metadata.find((item) => item.name === name)!),
					multipleCredentials: multipleCredentials.mode,
				},
				diagnostics,
				warnings,
			};
}

type ConfigProblem = { code: string; message: string; suggestion: string };

/**
 * Reads `priority`: absent for declaration order, or a literal list naming every scheme exactly
 * once.
 *
 * @param names - The declared scheme names, in declaration order
 */
function schemePriority(
	config: ts.ObjectLiteralExpression,
	names: readonly string[],
): { order: string[]; problems: ConfigProblem[] } {
	const node = memberNode(config, "priority");

	if (!node) {
		return { order: [...names], problems: [] };
	}

	const listed = ts.isExpression(node) ? stringList(node) : undefined;
	const at = `The authentication priority in ${configFile}`;
	const suggestion = `List every scheme exactly once, in the order Routa selects among presented credentials: priority: [${names.map((name) => JSON.stringify(name)).join(", ")}].`;

	if (!listed) {
		return {
			order: [],
			problems: [
				{
					code: "ROUTA_AUTH_CONFIG_UNRESOLVED",
					message: `${at} is not a literal list of scheme names.`,
					suggestion,
				},
			],
		};
	}

	const problems: ConfigProblem[] = [];

	for (const [index, name] of listed.entries()) {
		if (!names.includes(name)) {
			problems.push({
				code: "ROUTA_AUTH_SCHEME_UNKNOWN",
				message: `${at} lists "${name}", which schemes does not declare.`,
				suggestion,
			});
		} else if (listed.indexOf(name) !== index) {
			problems.push({
				code: "ROUTA_AUTH_PRIORITY_INVALID",
				message: `${at} lists "${name}" more than once.`,
				suggestion,
			});
		}
	}

	for (const name of names.filter((item) => !listed.includes(item))) {
		problems.push({
			code: "ROUTA_AUTH_PRIORITY_INVALID",
			message: `${at} omits "${name}".`,
			suggestion,
		});
	}

	return { order: listed, problems };
}

/** Reads `multipleCredentials`: absent for `"priority"`, or the literal `"priority"` or `"reject"`. */
function multipleCredentialsMode(config: ts.ObjectLiteralExpression): {
	mode: "priority" | "reject";
	problems: ConfigProblem[];
} {
	const node = memberNode(config, "multipleCredentials");
	const value = node && ts.isExpression(node) ? unwrapExpression(node) : undefined;
	const at = `The authentication multipleCredentials in ${configFile}`;
	const suggestion =
		'Write multipleCredentials: "priority" to authenticate the first presented credential by priority, or "reject" to answer ambiguousCredentials (400).';

	if (!node) {
		return { mode: "priority", problems: [] };
	}

	if (!value || !ts.isStringLiteralLike(value)) {
		return {
			mode: "priority",
			problems: [
				{
					code: "ROUTA_AUTH_CONFIG_UNRESOLVED",
					message: `${at} is not the literal "priority" or "reject".`,
					suggestion,
				},
			],
		};
	}

	if (value.text !== "priority" && value.text !== "reject") {
		return {
			mode: "priority",
			problems: [
				{
					code: "ROUTA_AUTH_CONFIG_INVALID",
					message: `${at} is ${JSON.stringify(value.text)}. Use "priority" or "reject".`,
					suggestion,
				},
			],
		};
	}

	return { mode: value.text, problems: [] };
}

/** The string literals an array literal lists, or `undefined` when it is anything else. */
function stringList(expression: ts.Expression): string[] | undefined {
	const array = unwrapExpression(expression);

	if (!ts.isArrayLiteralExpression(array)) {
		return undefined;
	}

	const values: string[] = [];

	for (const element of array.elements) {
		const value = unwrapExpression(element as ts.Expression);

		if (!ts.isStringLiteralLike(value)) {
			return undefined;
		}

		values.push(value.text);
	}

	return values;
}

/**
 * Reads where a scheme's credential travels: nothing more for Bearer, a literal header name for
 * an API key, or a literal cookie name for a session.
 */
function schemeTransport(
	kind: SchemeKind,
	options: ts.ObjectLiteralExpression,
):
	| { kind: "bearer" }
	| { kind: "apiKey"; header: string }
	| { kind: "sessionCookie"; cookie: string }
	| { kind: "custom"; transport: CustomTransportMetadata }
	| SchemeProblem {
	if (kind === "bearer") {
		return { kind };
	}

	if (kind === "custom") {
		const transport = customTransport(options);
		return "problem" in transport ? transport : { kind, transport };
	}

	const [key, noun, example, grammar] =
		kind === "apiKey"
			? (["header", "header", "x-api-key", "an HTTP header name"] as const)
			: (["cookie", "cookie", "session", "a cookie name"] as const);
	const node = memberNode(options, key);
	const value = node && ts.isExpression(node) ? unwrapExpression(node) : undefined;
	const suggestion = `Write the ${noun} name as a string literal of letters, digits, and !#$%&'*+-.^_\`|~, such as ${key}: "${example}".`;

	if (!value || !ts.isStringLiteralLike(value)) {
		return {
			code: "ROUTA_AUTH_CONFIG_UNRESOLVED",
			problem: `declares a ${noun} that is not a string literal.`,
			suggestion,
		};
	}

	if (!tokenNamePattern.test(value.text)) {
		return {
			code: "ROUTA_AUTH_CONFIG_INVALID",
			problem: `declares ${noun} ${JSON.stringify(value.text)}, which is not ${grammar}.`,
			suggestion,
		};
	}

	return kind === "apiKey" ? { kind, header: value.text } : { kind, cookie: value.text };
}

type SchemeProblem = { code: string; problem: string; suggestion: string };

const customTransportSuggestion =
	'Write the transport as a literal that names one header or cookie: { header: "x-client-cert" }, { header: "authorization", scheme: "Basic" }, or { cookie: "sid" }.';

/**
 * Reads a custom scheme's transport: a literal object with a header name and an optional
 * `Authorization` auth-scheme, or a cookie name.
 */
function customTransport(
	options: ts.ObjectLiteralExpression,
): CustomTransportMetadata | SchemeProblem {
	const problem = (code: string, text: string): SchemeProblem => ({
		code,
		problem: text,
		suggestion: customTransportSuggestion,
	});
	const node = memberNode(options, "transport");

	if (!node) {
		return problem("ROUTA_AUTH_CONFIG_INVALID", "declares no transport.");
	}

	const object = objectLiteral(node);

	if (!object || hasUnreadableMember(object)) {
		return problem(
			"ROUTA_AUTH_CONFIG_UNRESOLVED",
			"declares a transport that is not a literal { header }, { header, scheme }, or { cookie } object.",
		);
	}

	const keys = object.properties.map(
		(property) => propertyName((property as ts.PropertyAssignment).name) as string,
	);
	const unknown = keys.find((key) => key !== "header" && key !== "scheme" && key !== "cookie");

	if (unknown !== undefined) {
		return problem(
			"ROUTA_AUTH_CONFIG_INVALID",
			`declares transport "${unknown}". A transport reads one header, with an optional Authorization scheme, or one cookie.`,
		);
	}

	if (keys.includes("header") === keys.includes("cookie")) {
		return problem(
			"ROUTA_AUTH_CONFIG_INVALID",
			keys.includes("header")
				? "declares a transport with both header and cookie. Read one header or one cookie."
				: "declares a transport without a header or cookie.",
		);
	}

	const values: Record<string, string> = {};

	for (const key of keys) {
		const value = literalMember(object, key);

		if (value === undefined) {
			return problem(
				"ROUTA_AUTH_CONFIG_UNRESOLVED",
				`declares a transport ${key} that is not a string literal.`,
			);
		}

		values[key] = value;
	}

	const { header, scheme, cookie } = values;

	if (cookie !== undefined) {
		return scheme !== undefined
			? problem(
					"ROUTA_AUTH_CONFIG_INVALID",
					`declares transport scheme "${scheme}" on a cookie. A transport scheme applies only to the Authorization header.`,
				)
			: tokenNamePattern.test(cookie)
				? { cookie }
				: problem(
						"ROUTA_AUTH_CONFIG_INVALID",
						`declares transport cookie ${JSON.stringify(cookie)}, which is not a cookie name.`,
					);
	}

	if (!tokenNamePattern.test(header!)) {
		return problem(
			"ROUTA_AUTH_CONFIG_INVALID",
			`declares transport header ${JSON.stringify(header)}, which is not an HTTP header name.`,
		);
	}

	if (scheme === undefined) {
		return { header: header! };
	}

	if (header!.toLowerCase() !== "authorization") {
		return problem(
			"ROUTA_AUTH_CONFIG_INVALID",
			`declares transport scheme ${JSON.stringify(scheme)} on the ${header!.toLowerCase()} header. A transport scheme applies only to the Authorization header.`,
		);
	}

	return tokenNamePattern.test(scheme)
		? { header: header!, scheme }
		: problem(
				"ROUTA_AUTH_CONFIG_INVALID",
				`declares transport scheme ${JSON.stringify(scheme)}, which is not an HTTP auth-scheme.`,
			);
}

/** The members each OpenAPI security scheme type accepts besides `type` and `description`. */
const openapiMembers: Record<CustomOpenApiMetadata["type"], readonly string[]> = {
	http: ["scheme", "bearerFormat"],
	apiKey: ["in", "name"],
	mutualTLS: [],
};

/**
 * Reads a custom scheme's OpenAPI metadata: a literal Security Scheme Object that agrees with
 * the transport. `http` describes one `Authorization` auth-scheme, `apiKey` a header or cookie
 * the scheme reads whole, and `mutualTLS` a header other than `Authorization`, such as a trusted
 * proxy's client-certificate header.
 */
function customOpenApi(
	options: ts.ObjectLiteralExpression,
	transport: CustomTransportMetadata,
): CustomOpenApiMetadata | SchemeProblem {
	const problem = (code: string, text: string): SchemeProblem => ({
		code,
		problem: text,
		suggestion:
			'Describe the public security scheme as a literal that agrees with the transport, such as openapi: { type: "http", scheme: "basic" } for { header: "authorization", scheme: "Basic" }, { type: "apiKey", in: "header", name: "x-signed" } for { header: "x-signed" }, or { type: "mutualTLS" } for a trusted proxy\'s client-certificate header.',
	});
	const invalid = (text: string) =>
		problem("ROUTA_AUTH_CONFIG_INVALID", `declares openapi ${text}`);
	const node = memberNode(options, "openapi");

	if (!node) {
		return problem("ROUTA_AUTH_CONFIG_INVALID", "declares no openapi metadata.");
	}

	const object = objectLiteral(node);

	if (!object || hasUnreadableMember(object)) {
		return problem(
			"ROUTA_AUTH_CONFIG_UNRESOLVED",
			"declares openapi metadata that is not a literal object.",
		);
	}

	const type = literalMember(object, "type") as CustomOpenApiMetadata["type"] | undefined;

	if (type === undefined || !Object.hasOwn(openapiMembers, type)) {
		return memberNode(object, "type") && type === undefined
			? problem(
					"ROUTA_AUTH_CONFIG_UNRESOLVED",
					"declares openapi type that is not a string literal.",
				)
			: invalid(
					type === undefined
						? 'metadata without a type. Use "http", "apiKey", or "mutualTLS".'
						: `type ${JSON.stringify(type)}. Use "http", "apiKey", or "mutualTLS".`,
				);
	}

	const values: Record<string, string> = {};

	for (const property of object.properties) {
		const key = propertyName((property as ts.PropertyAssignment).name) as string;

		if (key !== "type" && key !== "description" && !openapiMembers[type].includes(key)) {
			return invalid(`"${key}", which { type: "${type}" } does not accept.`);
		}

		const value = literalMember(object, key);

		if (value === undefined) {
			return problem(
				"ROUTA_AUTH_CONFIG_UNRESOLVED",
				`declares openapi ${key} that is not a string literal.`,
			);
		}

		values[key] = value;
	}

	const header = "header" in transport ? transport.header.toLowerCase() : undefined;
	const authScheme = "header" in transport ? transport.scheme : undefined;

	if (type === "http") {
		const { scheme, bearerFormat } = values;

		if (scheme === undefined || !tokenNamePattern.test(scheme)) {
			return invalid('{ type: "http" } without an HTTP auth-scheme, such as scheme: "basic".');
		}

		if (authScheme?.toLowerCase() !== scheme.toLowerCase()) {
			return invalid(
				`{ type: "http" }, which needs an { header: "authorization", scheme } transport whose scheme is "${scheme}".`,
			);
		}

		if (bearerFormat !== undefined && scheme.toLowerCase() !== "bearer") {
			return invalid('bearerFormat, which applies only to scheme "bearer".');
		}
	}

	if (type === "apiKey") {
		if (authScheme !== undefined) {
			return invalid(
				`{ type: "apiKey" }, which cannot describe one Authorization auth-scheme. Use { type: "http", scheme: "${authScheme}" }.`,
			);
		}

		const [location, name] =
			"cookie" in transport ? ["cookie", transport.cookie] : ["header", transport.header];
		const named =
			location === "cookie" ? values.name === name : values.name?.toLowerCase() === header;

		if (values.in !== location || !named) {
			return invalid(
				`{ type: "apiKey" }, which must name the transport: in: "${location}", name: "${name}".`,
			);
		}
	}

	if (type === "mutualTLS" && (header === undefined || header === "authorization")) {
		return invalid(
			`{ type: "mutualTLS" }, which needs a header transport other than Authorization, such as a trusted proxy's client-certificate header.`,
		);
	}

	return values as CustomOpenApiMetadata;
}

/** A member's string literal value, or `undefined` when it is absent or anything else. */
function literalMember(object: ts.ObjectLiteralExpression, name: string): string | undefined {
	const node = memberNode(object, name);
	const value = node && ts.isExpression(node) ? unwrapExpression(node) : undefined;
	return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

/**
 * Where a scheme's credential travels: a whole header, one `Authorization` auth-scheme, or a
 * cookie. Header names and auth-schemes are lowercase.
 */
function transportOf(
	scheme: AuthenticationSchemeMetadata,
): { header: string; authScheme?: string } | { cookie: string } {
	const transport: CustomTransportMetadata =
		scheme.kind === "bearer"
			? { header: "authorization", scheme: "Bearer" }
			: scheme.kind === "apiKey"
				? { header: scheme.header }
				: scheme.kind === "sessionCookie"
					? { cookie: scheme.cookie }
					: scheme.transport;

	return "cookie" in transport
		? transport
		: {
				header: transport.header.toLowerCase(),
				...(transport.scheme !== undefined && { authScheme: transport.scheme.toLowerCase() }),
			};
}

/** What a scheme reads, for messages, such as `the x-api-key header`. */
function reads(scheme: AuthenticationSchemeMetadata): string {
	const transport =
		scheme.kind === "custom"
			? scheme.transport
			: scheme.kind === "bearer"
				? { header: "authorization", scheme: "Bearer" }
				: undefined;

	if (transport && "header" in transport && transport.scheme !== undefined) {
		return `the Authorization ${transport.scheme} credential`;
	}

	const identity = transportOf(scheme);
	return "cookie" in identity ? `the "${identity.cookie}" cookie` : `the ${identity.header} header`;
}

/**
 * Whether two schemes read the same credential: the same cookie, or the same header unless each
 * reads a different `Authorization` auth-scheme. A whole `Cookie` header reads every cookie.
 */
function overlaps(a: AuthenticationSchemeMetadata, b: AuthenticationSchemeMetadata): boolean {
	const [left, right] = [transportOf(a), transportOf(b)];

	if ("cookie" in left || "cookie" in right) {
		return "cookie" in left && "cookie" in right
			? left.cookie === right.cookie
			: ("header" in left ? left : (right as { header: string })).header === "cookie";
	}

	return (
		left.header === right.header
		&& (left.authScheme === undefined
			|| right.authScheme === undefined
			|| left.authScheme === right.authScheme)
	);
}

/** Whether a scheme reads part of a header: one cookie or one `Authorization` auth-scheme. */
function readsPart(scheme: AuthenticationSchemeMetadata): boolean {
	const transport = transportOf(scheme);
	return "cookie" in transport || transport.authScheme !== undefined;
}

const overlapSuggestions: Record<SchemeKind, string> = {
	bearer:
		"Declare one Bearer scheme, and verify every token format it accepts in its authenticator.",
	apiKey:
		"Declare one API-key scheme per header, and verify every key format it accepts in its authenticator.",
	sessionCookie:
		"Declare one session scheme per cookie, and verify every session format it accepts in its authenticator.",
	custom:
		"Give each scheme its own transport, and verify every credential format it accepts in one authenticator. A custom transport without a scheme reads the whole header, and a Cookie header reads every cookie.",
};

/** Why a scheme reads a credential another scheme already reads, or `undefined`. */
function transportOverlap(
	scheme: AuthenticationSchemeMetadata,
	earlier: readonly AuthenticationSchemeMetadata[],
): { message: string; suggestion: string } | undefined {
	const header = scheme.kind === "apiKey" ? scheme.header.toLowerCase() : undefined;

	if (header === "authorization") {
		return {
			message: `Authentication scheme "${scheme.name}" reads the Authorization header, which carries Authorization-scheme credentials such as Bearer.`,
			suggestion:
				"Use bearer() for Bearer tokens, or read the API key from its own header, such as x-api-key.",
		};
	}

	if (header === "cookie") {
		return {
			message: `Authentication scheme "${scheme.name}" reads the Cookie header, which carries cookies.`,
			suggestion:
				"Use sessionCookie() for a session cookie, or read the API key from its own header, such as x-api-key.",
		};
	}

	const other = earlier.find((item) => overlaps(item, scheme));

	if (!other) {
		return undefined;
	}

	// Name the narrower credential both read, such as the cookie a whole Cookie header includes.
	const shared = readsPart(scheme) && !readsPart(other) ? reads(scheme) : reads(other);
	return {
		message: `Authentication schemes "${other.name}" and "${scheme.name}" both read ${shared}.`,
		suggestion: overlapSuggestions[other.kind === scheme.kind ? scheme.kind : "custom"],
	};
}

/** A node read as an object literal: written in place, or a `const` bound to one. */
function readObject(
	cwd: string,
	file: string,
	node: ts.Node,
	parser: ts.SourceFileParser,
): { file: string; object: ts.ObjectLiteralExpression } | undefined {
	return ts.isExpression(node) ? spreadObject(cwd, file, node, parser, 0) : undefined;
}

/**
 * Whether an object has a spread, computed key, method, or accessor that could hide a fact.
 *
 * @param methods - Whether a method with a plain name is readable, as in descriptor options
 */
function hasUnreadableMember(object: ts.ObjectLiteralExpression, methods = false): boolean {
	return object.properties.some(
		(property) =>
			!(
				ts.isPropertyAssignment(property)
				|| ts.isShorthandPropertyAssignment(property)
				|| (methods && ts.isMethodDeclaration(property))
			) || propertyName(property.name) === undefined,
	);
}

/** The value of a named member, including a shorthand one, or the method that declares it. */
function memberNode(object: ts.ObjectLiteralExpression, name: string): ts.Node | undefined {
	for (const property of object.properties) {
		if (ts.isPropertyAssignment(property) && propertyName(property.name) === name) {
			return property.initializer;
		}

		if (ts.isShorthandPropertyAssignment(property) && propertyName(property.name) === name) {
			return property.name;
		}

		if (ts.isMethodDeclaration(property) && propertyName(property.name) === name) {
			return property;
		}
	}
}

/**
 * Follows a scheme value to its `bearer({ ... })`, `apiKey({ ... })`, or `sessionCookie({ ... })`
 * call, through `const` bindings and imports.
 */
function schemeDescriptor(
	cwd: string,
	file: string,
	expression: ts.Expression,
	parser: ts.SourceFileParser,
): { file: string; kind: SchemeKind; options: ts.ObjectLiteralExpression } | undefined {
	const read = (node: ts.Expression) => {
		for (const kind of Object.keys(kinds) as SchemeKind[]) {
			const call = coreCall(node, kinds[kind].call);
			const options = call && objectLiteral(call.arguments[0]);

			// A spread or computed key could hide or replace a contract fact. A method, such as
			// authenticate(token) { ... }, declares a function, which is never a contract fact.
			if (call) {
				return options && !hasUnreadableMember(options, true) ? { kind, options } : undefined;
			}
		}

		return undefined;
	};
	const node = unwrapExpression(expression);

	if (ts.isIdentifier(node)) {
		const bound = boundDeclaration(cwd, file, node.text, parser, read);
		return bound && { file: bound.file, ...bound.contract };
	}

	const descriptor = read(node);
	return descriptor && { file, ...descriptor };
}

/**
 * Reads a challenge override: absent, or a literal object with only a literal realm, and for a
 * custom scheme also a literal auth-scheme.
 */
function schemeChallenge(
	kind: SchemeKind,
	options: ts.ObjectLiteralExpression,
): { scheme?: string; realm?: string } | { problem: string } {
	const node = memberNode(options, "challenge");

	if (!node) {
		return {};
	}

	const challenge = objectLiteral(node);

	if (!challenge || hasUnreadableMember(challenge)) {
		return { problem: "declares a challenge override that is not a literal object." };
	}

	const accepted = kind === "custom" ? ["scheme", "realm"] : ["realm"];
	const read: { scheme?: string; realm?: string } = {};

	for (const property of challenge.properties) {
		const key = propertyName((property as ts.PropertyAssignment).name) as "scheme" | "realm";

		if (!accepted.includes(key)) {
			return {
				problem:
					kind === "custom"
						? `declares challenge "${key}". A custom challenge override accepts only scheme and realm.`
						: `declares challenge "${key}". ${kinds[kind].article} ${kinds[kind].challenge} challenge override accepts only realm.`,
			};
		}

		const value = literalMember(challenge, key);

		if (value === undefined) {
			return { problem: `declares a challenge ${key} that is not a string literal.` };
		}

		if (key === "scheme" && !tokenNamePattern.test(value)) {
			return { problem: "declares a challenge scheme that is not an HTTP auth-scheme." };
		}

		if (key === "realm" && !isRealm(value)) {
			return {
				problem:
					'declares a challenge realm that is empty or has a character outside printable ASCII, " or \\.',
			};
		}

		read[key] = value;
	}

	return read;
}

/** The schemes each `requireAuth` guard lists, kept for guards that list them. */
const listedSchemes = new WeakMap<MiddlewareMetadata, readonly string[]>();

/**
 * Reads a `requireAuth(...)` call as middleware metadata, resolving its allowed schemes against
 * the configured ones. Returns `undefined` for any other expression.
 *
 * @param file - The module the call is written in, relative to the project root
 * @param placement - Where the guard runs from: the route file and `requireAuth` for an inline
 *   guard, or a folder `middleware.ts` and the name it exports the guard under
 */
export function requireAuthMiddleware(
	expression: ts.Expression,
	file: string,
	authentication: AuthenticationMetadata | undefined,
	placement: { file: string; name: string } = { file, name: "requireAuth" },
): { metadata: MiddlewareMetadata; diagnostics: Diagnostic[] } | undefined {
	const call = coreCall(expression, "requireAuth");

	if (!call) {
		return undefined;
	}

	const diagnostics: Diagnostic[] = [];
	const report = (code: string, message: string, suggestion: string) =>
		diagnostics.push({ code, severity: "error", message, file, suggestion });
	const configured = authentication?.schemes.map((scheme) => scheme.name) ?? [];
	const requested = requestedSchemes(call);

	if (!authentication) {
		report(
			"ROUTA_AUTH_NOT_CONFIGURED",
			`requireAuth() in ${file} needs authentication, but ${configFile} configures none.`,
			"Configure authentication in createRouta with a principal schema and a credential scheme, or remove requireAuth().",
		);
	} else if (requested === "unresolved") {
		report(
			"ROUTA_AUTH_REQUIREMENT_UNRESOLVED",
			`requireAuth() in ${file} declares options that cannot be statically read.`,
			'Call requireAuth() for any scheme, or list scheme names inline: requireAuth({ schemes: ["userToken"] }).',
		);
	} else if (requested?.length === 0) {
		report(
			"ROUTA_AUTH_REQUIREMENT_EMPTY",
			`requireAuth() in ${file} allows no schemes, so no request could pass it.`,
			"List at least one scheme, or call requireAuth() to accept any configured scheme.",
		);
	} else {
		for (const name of requested ?? []) {
			if (!configured.includes(name)) {
				report(
					"ROUTA_AUTH_SCHEME_UNKNOWN",
					`requireAuth() in ${file} allows scheme "${name}", which ${configFile} does not declare.`,
					`Use a declared scheme: ${configured.map((item) => JSON.stringify(item)).join(", ")}.`,
				);
			}
		}
	}

	const metadata: MiddlewareMetadata = {
		...placement,
		requires: [],
		provides: [],
		providesTypes: {},
		rejects: [
			{
				type: "authenticationRequired",
				status: authenticationOutcomes.authenticationRequired.status,
				description: authenticationOutcomes.authenticationRequired.description,
			},
		],
		security: [],
		permissions: [],
		authentication: {
			schemes: Array.isArray(requested)
				? requested.filter((name) => configured.includes(name))
				: configured,
		},
	};

	if (Array.isArray(requested)) {
		listedSchemes.set(metadata, requested);
	}

	return { metadata, diagnostics };
}

/**
 * The scheme names a `requireAuth` call lists: `undefined` without options, or `unresolved` when
 * the options are not an inline literal list of names.
 */
function requestedSchemes(call: ts.CallExpression): string[] | "unresolved" | undefined {
	if (call.arguments.length === 0) {
		return undefined;
	}

	const options = call.arguments.length === 1 ? objectLiteral(call.arguments[0]) : undefined;

	if (!options || hasUnreadableMember(options) || options.properties.length !== 1) {
		return "unresolved";
	}

	const list = memberNode(options, "schemes");
	const array = list && ts.isExpression(list) ? unwrapExpression(list) : undefined;

	if (!array || !ts.isArrayLiteralExpression(array)) {
		return "unresolved";
	}

	const names: string[] = [];

	for (const element of array.elements) {
		const value = unwrapExpression(element as ts.Expression);

		if (!ts.isStringLiteralLike(value)) {
			return "unresolved";
		}

		names.push(value.text);
	}

	return names;
}

/** The `@routa-ts/core` functions that build middleware. */
export type MiddlewareConstructor =
	| "createMiddleware"
	| "createAuthorizationMiddleware"
	| "requireAuth";

/**
 * Whether a node names a core middleware constructor, or sets `requiresPrincipal: true`, directly
 * or through project code.
 *
 * @param file - The module the node is written in, relative to the project root
 */
export function referencesMiddleware(
	cwd: string,
	file: string,
	node: ts.Node,
	parser: ts.SourceFileParser,
	constructor: MiddlewareConstructor | "requiresPrincipal",
): boolean {
	const matches = (child: ts.Node) =>
		constructor === "requiresPrincipal"
			? ts.isPropertyAssignment(child)
				&& propertyName(child.name) === constructor
				&& unwrapExpression(child.initializer).kind === ts.SyntaxKind.TrueKeyword
			: coreExportName(child) === constructor;
	return (
		findReference(cwd, file, node, parser, {
			node: (child) => matches(child) || undefined,
			package: () => undefined,
		}) === true
	);
}

/**
 * The package or path alias a node reaches, directly or through project code, whose values Routa
 * cannot follow. Node.js, Zod and Routa itself do not count, because Routa knows that what they
 * return is not middleware, or reads it.
 *
 * @param file - The module the node is written in, relative to the project root
 */
export function referencedPackage(
	cwd: string,
	file: string,
	node: ts.Node,
	parser: ts.SourceFileParser,
): string | undefined {
	return findReference(cwd, file, node, parser, {
		node: () => undefined,
		package: (specifier) =>
			isBuiltin(specifier) || /^(?:zod|@routa-ts\/core)(?:\/|$)/.test(specifier)
				? undefined
				: specifier,
	});
}

/** What a search through project code looks for: a node, or a package the code reaches. */
type ReferenceMatch<T> = {
	node: (node: ts.Node) => T | undefined;
	package: (specifier: string) => T | undefined;
};

/**
 * The first match in a node and the project code it names, followed through `const` bindings,
 * functions, imports, and re-exports at any depth. Types and package code are not followed.
 */
function findReference<T>(
	cwd: string,
	file: string,
	node: ts.Node,
	parser: ts.SourceFileParser,
	match: ReferenceMatch<T>,
	// The bindings already followed, as `file\0name`.
	seen = new Set<string>(),
): T | undefined {
	const follow = (binding: Omit<ModuleExport, "exportedName">): T | undefined => {
		const key = `${binding.file}\0${binding.name}`;
		if (seen.has(key)) return;
		seen.add(key);
		const target = binding.value ?? binding.from;
		if (target) return findReference(cwd, binding.file, target, parser, match, seen);
		if (binding.package !== undefined) return match.package(binding.package);
		const source = parseTypeScriptFile(join(cwd, binding.file), parser);
		return firstFound(defaultExportModules(cwd, binding.file, source, binding.name), (module) =>
			followModule(module, "default"),
		);
	};
	/** Follows one member of a project module, or every export when the member is not known. */
	const followModule = (module: string, member: string | undefined): T | undefined => {
		const source = parseTypeScriptFile(join(cwd, module), parser);
		const named = moduleExports(cwd, module, source, parser).filter(
			(exported) => member === undefined || exported.exportedName === member,
		);
		const value =
			member === undefined || member === "default" ? defaultExportValue(source) : undefined;
		return firstFound(value ? [...named, { file: module, name: "default", value }] : named, follow);
	};
	const visit = (child: ts.Node): T | undefined => {
		if (ts.isTypeNode(child)) return;
		const found = match.node(child);
		if (found !== undefined) return found;

		if (ts.isPropertyAccessExpression(child) || ts.isElementAccessExpression(child)) {
			const owner = unwrapExpression(child.expression);
			const module =
				ts.isIdentifier(owner) && namespaceModule(cwd, file, child.getSourceFile(), owner.text);
			const member = ts.isPropertyAccessExpression(child)
				? child.name.text
				: literalText(child.argumentExpression);
			if (module && member !== undefined) return followModule(module, member);
		}

		if (ts.isCallExpression(child) && child.expression.kind === ts.SyntaxKind.ImportKeyword) {
			const specifier = child.arguments[0] && literalText(child.arguments[0]);
			const module = specifier && resolveImportFile(cwd, file, specifier);
			if (module) return followModule(module, undefined);
			if (specifier && isPackageSpecifier(specifier)) return match.package(specifier);
		}

		if (!ts.isIdentifier(child)) return ts.forEachChild(child, visit);
		if (namesOnly(child)) return;

		const sourceFile = child.getSourceFile();
		const binding = localBinding(cwd, file, sourceFile, child.text, parser);
		if (binding !== "none") return follow(binding);
		const module = namespaceModule(cwd, file, sourceFile, child.text);
		const specifier = importedPackage(sourceFile, child.text);
		return module
			? followModule(module, undefined)
			: specifier === undefined
				? undefined
				: match.package(specifier);
	};

	return visit(node);
}

function firstFound<T, U>(items: readonly T[], find: (item: T) => U | undefined): U | undefined {
	for (const item of items) {
		const found = find(item);
		if (found !== undefined) return found;
	}
}

function literalText(expression: ts.Expression): string | undefined {
	const value = unwrapExpression(expression);
	return ts.isStringLiteralLike(value) ? value.text : undefined;
}

/**
 * Whether an identifier only names something, such as a property key or a `.member`, rather than
 * referring to a binding, so `{ signedIn: true }` beside a `signedIn` guard is not a reference.
 */
function namesOnly(identifier: ts.Identifier): boolean {
	const { parent } = identifier;
	return (
		((ts.isPropertyAssignment(parent)
			|| ts.isPropertyDeclaration(parent)
			|| ts.isPropertySignatureDeclaration(parent)
			|| ts.isMethodDeclaration(parent)
			|| ts.isGetAccessorDeclaration(parent)
			|| ts.isSetAccessorDeclaration(parent)
			|| ts.isPropertyAccessExpression(parent))
			&& parent.name === identifier)
		|| (ts.isBindingElement(parent) && parent.propertyName === identifier)
	);
}

/**
 * The schemes an operation accepts, in priority order: those every `requireAuth` guard in its
 * middleware chain allows, or every configured scheme without a guard. Generated types, route
 * metadata, and OpenAPI all read an operation's accepted schemes from here.
 */
export function allowedSchemes(
	chain: readonly MiddlewareMetadata[],
	authentication: AuthenticationMetadata,
): string[] {
	return chain.reduce(
		(allowed, item) =>
			item.authentication
				? allowed.filter((name) => item.authentication!.schemes.includes(name))
				: allowed,
		authentication.schemes.map((scheme) => scheme.name),
	);
}

/**
 * The authentication outcomes Routa owns on an operation, or none without application
 * authentication. Route metadata, the routes command, and OpenAPI all read them from here.
 */
export function operationOutcomes(
	chain: readonly MiddlewareMetadata[],
	authentication: AuthenticationMetadata | undefined,
): AuthenticationOutcomeName[] {
	return authentication
		? operationAuthenticationOutcomes({
				guarded: chain.some((item) => item.authentication),
				multipleCredentials: authentication.multipleCredentials,
				allowedSchemes: allowedSchemes(chain, authentication).length,
			})
		: [];
}

/**
 * Checks how the `requireAuth` guards on each operation compose, in execution order from the
 * root folder to the method. Guards that each allow schemes, but none in common, are an error,
 * since no request could pass them; a guard that allows no configured scheme is reported where it
 * is written. A guard that lists a scheme an earlier guard excludes gets a warning: requirements
 * only narrow, so that scheme never authenticates there.
 */
export function requirementCompositionDiagnostics(
	routes: ReadonlyArray<{
		file: string;
		path: string;
		methods: readonly string[];
		middleware: readonly MiddlewareMetadata[];
		methodMiddleware: Readonly<Record<string, readonly MiddlewareMetadata[]>>;
	}>,
	authentication: AuthenticationMetadata | undefined,
): Diagnostic[] {
	const diagnostics = new Map<string, Diagnostic>();

	for (const route of routes) {
		for (const method of route.methods) {
			const chain = route.methodMiddleware[method.toLowerCase()] ?? route.middleware;
			let enforced = false;
			for (const [index, item] of chain.entries()) {
				if (item.requiresPrincipal && (!authentication || !enforced)) {
					const message = `${item.name} at middleware[${index}] on ${method} ${route.path} requires an authenticated principal.`;
					diagnostics.set(message, {
						code: "ROUTA_PRINCIPAL_REQUIRED",
						severity: "error",
						file: item.file,
						routePath: route.path,
						message,
						suggestion: "Configure authentication and place requireAuth() before this middleware.",
					});
				}
				if (item.authentication) enforced = true;
			}
			if (!authentication) continue;
			const guards = chain.filter((item) => item.authentication);

			if (
				guards.length > 1
				&& guards.every((guard) => guard.authentication!.schemes.length > 0)
				&& allowedSchemes(chain, authentication).length === 0
			) {
				const message = `requireAuth() guards on ${method} ${route.path} allow no scheme in common, so no request could pass them: ${guards
					.filter((guard) => listedSchemes.has(guard))
					.map((guard) => `${guard.file} allows ${quotedList(guard.authentication!.schemes)}`)
					.join("; ")}.`;
				diagnostics.set(message, {
					code: "ROUTA_AUTH_REQUIREMENT_EMPTY",
					severity: "error",
					message,
					file: route.file,
					routePath: route.path,
					suggestion:
						"Allow at least one scheme in every requireAuth() guard on the operation, or remove a guard. A descendant cannot widen a requirement it inherits.",
				});
				continue;
			}

			for (const warning of wideningWarnings(guards, authentication)) {
				diagnostics.set(`${warning.file}\0${warning.message}`, warning);
			}
		}
	}

	return [...diagnostics.values()];
}

/** Warnings for guards in one chain that list schemes an earlier guard excludes. */
function wideningWarnings(
	guards: readonly MiddlewareMetadata[],
	authentication: AuthenticationMetadata,
): Diagnostic[] {
	const warnings: Diagnostic[] = [];

	for (const [index, guard] of guards.entries()) {
		const earlier = guards.slice(0, index);
		const inherited = allowedSchemes(earlier, authentication);
		const dropped = (listedSchemes.get(guard) ?? []).filter(
			(name) => guard.authentication!.schemes.includes(name) && !inherited.includes(name),
		);
		const accepted = allowedSchemes(guards.slice(0, index + 1), authentication);

		if (index === 0 || dropped.length === 0 || accepted.length === 0) {
			continue;
		}

		const excluding = [
			...new Set(
				earlier
					.filter((item) => dropped.some((name) => !item.authentication!.schemes.includes(name)))
					.map((item) => item.file),
			),
		];
		const follows =
			excluding.length === 1
				? `the requireAuth() in ${excluding[0]} it follows does not`
				: `the requireAuth() guards in ${excluding.join(" and ")} it follows do not`;
		warnings.push({
			code: "ROUTA_AUTH_REQUIREMENT_WIDENED",
			severity: "warning",
			message: `requireAuth() in ${guard.file} allows ${quotedList(dropped)}, which ${follows}. Requirements only narrow, so it accepts ${quotedList(accepted)}.`,
			file: guard.file,
			suggestion: `Remove ${quotedList(dropped)} from the list. A descendant cannot widen or remove a requirement it inherits; to accept another scheme, allow it in the guard it follows.`,
		});
	}

	return warnings;
}

/** Scheme names as a quoted, comma-separated list. */
function quotedList(names: readonly string[]): string {
	return names.map((name) => JSON.stringify(name)).join(", ");
}
