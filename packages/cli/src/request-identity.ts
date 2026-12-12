import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	correlationHeaderProblem,
	correlationValueSchema,
	defaultCorrelationHeader,
	type HeaderCredentialScheme,
	requestIdHeader,
} from "@routa-ts/contract-rules";
import { propertyName, unwrapExpression } from "./ast.js";
import type { AuthenticationMetadata } from "./authentication.js";
import type { Diagnostic } from "./project.js";
import { mayHoldConfigMember, routaConfigMember, spreadObject } from "./services.js";
import * as ts from "./typescript.js";

const configFile = "src/routa.ts";

/**
 * The OpenAPI Header Objects for the identity Routa sends on every response: `x-request-id`
 * always, and the correlation header, which carries a value only when the request sent a valid one.
 */
export function identityHeaders(correlationHeader: string | undefined): Record<string, unknown> {
	return {
		[requestIdHeader]: {
			required: true,
			description: "The request identity Routa generated for this request.",
			schema: { type: "string", format: "uuid" },
		},
		...(correlationHeader && {
			[correlationHeader]: {
				description:
					"The caller's correlation ID, echoed when the request sent one valid value in this header.",
				// A copy, so the YAML writer never aliases one schema object across responses.
				schema: { ...correlationValueSchema },
			},
		}),
	};
}

const shape =
	'Write correlation: true, false, or { header: "x-correlation-id" } with a string literal header. Generated OpenAPI documents the header, so routa generate reads it without running src/routa.ts.';

/**
 * Reads the `correlation` field of the `createRouta` config in `src/routa.ts` without executing
 * it. Whether correlation is on and which header it reads change the HTTP contract, so a value
 * Routa cannot read is an error, not an omitted header. A spread, config argument, or default
 * export that resolves to an object literal or a `createRouta` call is read in place. Any other
 * spread, computed key, config argument, or default export whose type may hold `correlation`,
 * including a `RoutaConfig`, is an error; one whose type has no such member, such as a spread of
 * `{ host: string; port: number }`, is ignored.
 *
 * The header cannot be one a declared credential scheme reads. Only the scheme declarations
 * `routa generate` read statically are compared; an authenticator never runs.
 *
 * @param authentication - The authentication contract `src/routa.ts` declares, when readable
 * @returns The lowercase correlation header when correlation is on, and diagnostics
 */
export function applicationCorrelation(
	cwd: string,
	parser: ts.SourceFileParser,
	authentication?: AuthenticationMetadata,
): { header?: string; diagnostics: Diagnostic[]; warnings: Diagnostic[] } {
	if (!existsSync(join(cwd, configFile))) {
		return { diagnostics: [], warnings: [] };
	}

	const { declaration, hidden } = routaConfigMember(cwd, parser, "correlation");
	const hiding = hidden.find((part) => mayHoldConfigMember(cwd, parser, part, "correlation"));

	if (hiding) {
		return {
			diagnostics: [
				{
					code: "ROUTA_CORRELATION_CONFIG_UNRESOLVED",
					severity: "error",
					message: `The createRouta config in ${configFile} has a spread, computed key, config argument, or default export whose type may hold correlation, so routa generate cannot read the correlation header.`,
					file: hiding.file,
					suggestion:
						"Write correlation as a visible member of the createRouta call in src/routa.ts, after every spread. Spread only object literals and createRouta calls, written in place or bound to a const, or values whose type has no correlation member, such as { host: string; port: number }; a RoutaConfig may hold one. Generated OpenAPI documents the correlation header, so routa generate reads it without running src/routa.ts.",
				},
			],
			warnings: [],
		};
	}

	if (!declaration) {
		return { diagnostics: [], warnings: [] };
	}

	const fail = (code: string, message: string, suggestion: string, file = declaration.file) => ({
		diagnostics: [{ code, severity: "error" as const, message, file, suggestion }],
		warnings: [],
	});
	const header = correlationHeader(cwd, declaration.file, declaration.node, parser);

	if (header === undefined) {
		return fail(
			"ROUTA_CORRELATION_CONFIG_UNRESOLVED",
			`The correlation config in ${configFile} cannot be statically read.`,
			shape,
		);
	}

	if (header === false) {
		return { diagnostics: [], warnings: [] };
	}

	const problem = correlationHeaderProblem(header, credentialHeaders(authentication));

	if (problem) {
		return fail(
			problem.kind === "invalid"
				? "ROUTA_CORRELATION_HEADER_INVALID"
				: "ROUTA_CORRELATION_HEADER_CONFLICT",
			`The correlation header ${JSON.stringify(header)} in ${configFile} ${problem.reason}.`,
			problem.advice,
		);
	}

	return { header: header.toLowerCase(), diagnostics: [], warnings: [] };
}

/**
 * The schemes that read their credential from a header of their own. Bearer reads `authorization`
 * and cookie schemes read `cookie`, which are credential headers anyway.
 */
function credentialHeaders(
	authentication: AuthenticationMetadata | undefined,
): HeaderCredentialScheme[] {
	return (authentication?.schemes ?? []).flatMap((scheme) => {
		const header =
			scheme.kind === "apiKey"
				? scheme.header
				: scheme.kind === "custom" && "header" in scheme.transport
					? scheme.transport.header
					: undefined;
		return header === undefined ? [] : [{ kind: scheme.kind, name: scheme.name, header }];
	});
}

/**
 * The header a `correlation` value reads: as written for `{ header: "..." }`, the default for
 * `true`, `false` for a literal `false`, or `undefined` when the value cannot be read.
 */
function correlationHeader(
	cwd: string,
	file: string,
	node: ts.Node,
	parser: ts.SourceFileParser,
): string | false | undefined {
	if (!ts.isExpression(node)) {
		return undefined;
	}

	const value = unwrapExpression(node);

	if (value.kind === ts.SyntaxKind.TrueKeyword) {
		return defaultCorrelationHeader;
	}

	if (value.kind === ts.SyntaxKind.FalseKeyword) {
		return false;
	}

	const object = spreadObject(cwd, file, value, parser, 0)?.object;
	const [member, ...others] = object?.properties ?? [];

	if (
		!member
		|| others.length > 0
		|| !ts.isPropertyAssignment(member)
		|| propertyName(member.name) !== "header"
	) {
		return undefined;
	}

	const header = unwrapExpression(member.initializer);
	return ts.isStringLiteralLike(header) ? header.text : undefined;
}
