import { join, relative } from "node:path";
import { callName, objectLiteral, objectProperty, propertyValue, unwrapExpression } from "./ast.js";
import {
	boundDeclaration,
	exportedDeclaration,
	type ModuleDeclaration,
	namedImportMap,
	type OutcomeEntry,
	outcomeEntries,
	parseTypeScriptFile,
} from "./declarations.js";
import type { RouteDeprecationMetadata, RouteMethodInputMetadata } from "./project.js";
import { readRouteFile } from "./route-file.js";
import { mayHoldConfigMember } from "./services.js";
import * as ts from "./typescript.js";

/**
 * Extracts route method contract metadata from a route file.
 *
 * @param file - Path to the route file
 * @returns Parsed contract metadata, whether a route config object was found, and the methods
 *   whose contract Routa cannot read
 */
export function parseRouteContract(
	file: string,
	parser: ts.SourceFileParser,
	cwd: string,
): {
	configFound: boolean;
	explicitOptions: boolean;
	unresolvedMethods: readonly string[];
	contract: Record<
		string,
		{
			responses: number[];
			responseTypes: string[];
			outcomes: ResponseOutcomeDeclaration[];
			inputs: RouteMethodInputMetadata;
			deprecation?: RouteDeprecationMetadata | undefined;
		}
	>;
} {
	const contract: Record<
		string,
		{
			responses: number[];
			responseTypes: string[];
			outcomes: ResponseOutcomeDeclaration[];
			inputs: RouteMethodInputMetadata;
			deprecation?: RouteDeprecationMetadata | undefined;
		}
	> = {};
	const routeFile = readRouteFile(parseTypeScriptFile(file, parser));

	if (!routeFile) {
		return { configFound: false, explicitOptions: false, unresolvedMethods: [], contract };
	}

	for (const [method, routeContract] of routeFile.contracts) {
		const entries = responseEntries(cwd, relative(cwd, file), routeContract, parser);
		contract[method] = {
			responses: entries.flatMap(({ outcome }) => {
				const status = outcome && objectProperty(outcome, "status");
				const value = status && numericValue(status.initializer);
				return value === undefined ? [] : [value];
			}),
			responseTypes: entries.flatMap(({ name }) => (name === undefined ? [] : [name])),
			outcomes: responseOutcomes(entries),
			inputs: routeInputs(routeContract),
			deprecation: routeDeprecation(routeContract),
		};
	}

	const hidden = routeFile.unreadMembers.flatMap(({ kind, node, methods }) =>
		methods.filter((method) =>
			mayHoldConfigMember(cwd, parser, { kind, file: relative(cwd, file), node }, method),
		),
	);

	return {
		configFound: true,
		explicitOptions: routeFile.explicitOptions,
		unresolvedMethods: [...new Set([...routeFile.unresolvedMethods, ...hidden])],
		contract,
	};
}

function routeDeprecation(
	routeContract: ts.ObjectLiteralExpression,
): RouteDeprecationMetadata | undefined {
	const property = objectProperty(routeContract, "deprecation");
	const deprecation = property ? objectLiteral(property.initializer) : undefined;
	const replacement = deprecation && objectProperty(deprecation, "replacement");
	const expression = replacement && unwrapExpression(replacement.initializer);
	return expression && ts.isStringLiteralLike(expression)
		? { replacement: expression.text }
		: undefined;
}

/** The entries of a route contract's `responses`, following shared outcome consts. */
function responseEntries(
	cwd: string,
	file: string,
	routeContract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
): OutcomeEntry[] {
	const responses = objectProperty(routeContract, "responses");
	const record = responses ? objectLiteral(responses.initializer) : undefined;
	return record ? outcomeEntries(cwd, file, record, parser) : [];
}

/** A named route outcome as written in source. `status` is set only for a numeric literal. */
export type ResponseOutcomeDeclaration = {
	name: string;
	status?: number | undefined;
	hasSchema: boolean;
};

function responseOutcomes(entries: readonly OutcomeEntry[]): ResponseOutcomeDeclaration[] {
	return entries.flatMap(({ name, outcome }) => {
		if (!outcome || name === undefined) {
			return [];
		}

		const status = objectProperty(outcome, "status");
		return [
			{
				name,
				...(status ? { status: numericValue(status.initializer) } : {}),
				hasSchema: Boolean(propertyValue(outcome, "schema")),
			},
		];
	});
}

/**
 * Finds the `createCookie({ ... })` declaration a module binds to a name, whether the module
 * declares it or imports it. Imports follow relative modules and re-export chains, the way
 * middleware does.
 *
 * @param file - The module that uses the cookie, relative to `cwd`
 * @param name - The cookie's local name in `file`
 * @returns The declaring file, declared name, and `createCookie` argument, or `undefined`
 */
export function cookieDeclaration(
	cwd: string,
	file: string,
	name: string,
	parser: ts.SourceFileParser,
): ModuleDeclaration | undefined {
	return boundDeclaration(cwd, file, name, parser, createCookieObject);
}

/**
 * Follows a module's named import to the `const` declaration behind it, through relative modules
 * and re-export chains, the way cookie handles and middleware resolve. Schemas the module
 * declares itself are not looked up here.
 *
 * @param file - The module that imports the schema, relative to `cwd`
 * @param name - The schema's local name in `file`
 * @returns The declaring file and declared name, or `undefined` when the import cannot be followed
 */
export function importedSchemaDeclaration(
	cwd: string,
	file: string,
	name: string,
	parser: ts.SourceFileParser,
): { file: string; name: string } | undefined {
	const source = namedImportMap(cwd, file, parseTypeScriptFile(join(cwd, file), parser)).get(name);
	return source && exportedDeclaration(cwd, source, parser, (expression) => expression);
}

/**
 * Extracts the configuration object from a `createCookie` call.
 */
function createCookieObject(expression: ts.Expression): ts.ObjectLiteralExpression | undefined {
	const unwrapped = unwrapExpression(expression);

	if (!ts.isCallExpression(unwrapped) || callName(unwrapped) !== "createCookie") {
		return;
	}

	return objectLiteral(unwrapped.arguments[0]);
}

/**
 * Extracts the declared input locations from a route contract.
 *
 * @param routeContract - The route contract object literal to inspect.
 * @returns An object indicating whether `params`, `query`, `headers`, `cookies`, and `body` inputs are declared.
 */
function routeInputs(routeContract: ts.ObjectLiteralExpression): RouteMethodInputMetadata {
	const input = objectProperty(routeContract, "input");
	const inputObject = input ? objectLiteral(input.initializer) : undefined;

	return {
		params: Boolean(inputObject && propertyValue(inputObject, "params")),
		query: Boolean(inputObject && propertyValue(inputObject, "query")),
		headers: Boolean(inputObject && propertyValue(inputObject, "headers")),
		cookies: Boolean(inputObject && propertyValue(inputObject, "cookies")),
		body: Boolean(inputObject && propertyValue(inputObject, "body")),
	};
}

/**
 * Extracts a numeric literal value from an expression.
 *
 * @param expression - The expression to inspect
 * @returns The numeric value, or `undefined` when the expression is not a numeric literal
 */
export function numericValue(expression: ts.Expression): number | undefined {
	const unwrapped = unwrapExpression(expression);

	if (ts.isNumericLiteral(unwrapped)) {
		return Number(unwrapped.text);
	}
}
