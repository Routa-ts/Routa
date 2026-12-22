import { join } from "node:path";
import {
	callName,
	coreCall,
	objectLiteral,
	objectProperties,
	objectProperty,
	propertyName,
	propertyValue,
	unwrapExpression,
} from "./ast.js";
import {
	type AuthenticationMetadata,
	folderGuard,
	referencesGuard,
	requireAuthMiddleware,
} from "./authentication.js";
import {
	boundDeclaration,
	localBinding,
	type DeclarationReader,
	moduleExports,
	resolveConstant,
	outcomeEntries,
	parseTypeScriptFile,
} from "./declarations.js";
import type { Diagnostic, MiddlewareMetadata, MiddlewareRejectMetadata } from "./project.js";
import { numericValue } from "./route-contracts.js";
import { readRouteFile } from "./route-file.js";
import {
	resolvedCoreName,
	callsCoreFactory,
	middlewareRequirement,
	requirementContract,
} from "./services.js";
import * as ts from "./typescript.js";
import { typeForExpression, zodObjectShape, zodType } from "./zod-types.js";

/** A folder `middleware.ts` file's middleware, in export order, and what Routa reports about it. */
export type FolderMiddleware = { middleware: MiddlewareMetadata[]; diagnostics: Diagnostic[] };

/**
 * Parses exported middleware declarations from a middleware file: `createMiddleware` contracts
 * and `requireAuth` guards, in export order.
 *
 * Each entry names the middleware file and the name it exports, which the runtime can import
 * even when the declaration is private to another module or exported under an alias.
 *
 * @param cwd - Project root used to resolve `file`.
 * @param file - Path to the middleware file relative to `cwd`.
 * @returns Metadata for each exported middleware declaration found in the file, and diagnostics
 *   for guards it cannot use.
 */
export function parseMiddlewareFile(
	cwd: string,
	file: string,
	parser: ts.SourceFileParser,
	authentication: AuthenticationMetadata | undefined,
): FolderMiddleware {
	const sourceFile = parseTypeScriptFile(join(cwd, file), parser);
	const read = middlewareReader(cwd, parser);
	const middleware: MiddlewareMetadata[] = [];
	const diagnostics: Diagnostic[] = [];

	const readsMiddleware = (expression: ts.Expression, from: string) =>
		read(expression, from) !== undefined;

	// Routa reads named folder exports; a default-exported guard would be missing from the chain.
	for (const statement of sourceFile.statements) {
		if (!ts.isExportAssignment(statement) || statement.isExportEquals) continue;
		const target = resolveConstant(cwd, file, statement.expression, parser);
		const declaration = target && read(target.expression, target.file);
		const shape = unwrapExpression(statement.expression);
		const plain = notMiddleware(cwd, file, statement.expression, parser);
		if (
			declaration?.authorization
			|| (declaration
				&& (principalValue(cwd, target.file, declaration.contract, parser)
					|| mayHidePrincipal(cwd, target.file, declaration.contract, parser)))
			|| (!plain
				&& (referencesGuard(cwd, file, shape, parser, "requiresPrincipal")
					|| referencesGuard(cwd, file, shape, parser, "createAuthorizationMiddleware")))
		)
			diagnostics.push({
				code: declaration?.authorization
					? "ROUTA_AUTHORIZATION_UNRESOLVED"
					: "ROUTA_MIDDLEWARE_UNRESOLVED",
				severity: "error",
				file,
				message:
					"A folder middleware file exports a principal guard as its default export, which Routa does not read.",
				suggestion:
					"Export the guard by name, such as export const mayEdit = createAuthorizationMiddleware({ ... }).",
			});
	}

	for (const exported of moduleExports(cwd, file, sourceFile, parser)) {
		// The core requireAuth is a guard even when imported under the name createMiddleware.
		const value = exported.value && ts.isExpression(exported.value) ? exported.value : undefined;
		// A `let` or `var` export can be reassigned after Routa reads it.
		const mutable =
			value
			&& ts.isVariableDeclaration(value.parent)
			&& !(value.parent.parent.flags & ts.NodeFlags.Const);
		const resolved = value ? resolveConstant(cwd, exported.file, value, parser) : undefined;
		if (resolved && !coreCall(resolved.expression, "requireAuth")) {
			const found = read(resolved.expression, resolved.file);
			const guard =
				found
				&& (found.authorization || principalValue(cwd, resolved.file, found.contract, parser));
			// Routa follows aliases of principal guards only. An ordinary middleware alias, such as
			// `export const legacy = audit`, keeps its earlier meaning: it is not another middleware.
			// Ordinary middleware keeps V0 folder discovery: identifier aliases and renamed
			// constructors were never part of the chain, so they do not start running now.
			const excluded =
				!guard
				&& !(found && mayHidePrincipal(cwd, resolved.file, found.contract, parser))
				&& ((value && ts.isIdentifier(unwrapExpression(value))) || found?.renamed);
			// An excluded ordinary export is skipped entirely, so a callback that mentions
			// requiresPrincipal does not turn it into a guard diagnostic.
			if (found && excluded) continue;
			const declaration = found;
			// A mutable guard could run something other than what Routa reads.
			if (declaration && mutable && guard) {
				diagnostics.push({
					code: declaration.authorization
						? "ROUTA_AUTHORIZATION_UNRESOLVED"
						: "ROUTA_MIDDLEWARE_UNRESOLVED",
					severity: "error",
					file,
					message: `Middleware ${exported.exportedName} is exported through let or var, so it can be reassigned after Routa reads it.`,
					suggestion: `Export ${exported.exportedName} with const.`,
				});
				continue;
			}
			if (declaration) {
				middleware.push(
					middlewareMetadata(cwd, parser, file, exported.exportedName, declaration, resolved.file),
				);
				continue;
			}
		}

		if (
			exported.value
			&& ts.isExpression(exported.value)
			&& !notMiddleware(cwd, exported.file, exported.value, parser)
			&& referencesGuard(
				cwd,
				exported.file,
				exported.value,
				parser,
				"createAuthorizationMiddleware",
			)
		) {
			diagnostics.push({
				code: "ROUTA_AUTHORIZATION_UNRESOLVED",
				severity: "error",
				file,
				message: `Cannot read the authorization contract for ${exported.exportedName}.`,
				suggestion: "Pass an object literal directly to createAuthorizationMiddleware.",
			});
			continue;
		}

		// A principal guard Routa cannot follow would be missing from the graph and refused at startup.
		const shape = value && unwrapExpression(value);
		if (
			shape
			&& !notMiddleware(cwd, exported.file, shape, parser)
			&& referencesGuard(cwd, exported.file, shape, parser, "requiresPrincipal")
		) {
			diagnostics.push({
				code: "ROUTA_MIDDLEWARE_UNRESOLVED",
				severity: "error",
				file,
				message: `Cannot read the principal guard contract for ${exported.exportedName}.`,
				suggestion: `Export ${exported.exportedName} with const, set to a createMiddleware call or a const alias of one.`,
			});
			continue;
		}
		const guard = folderGuard(cwd, file, exported, parser, authentication, readsMiddleware);
		middleware.push(...(guard.metadata ? [guard.metadata] : []));
		diagnostics.push(...guard.diagnostics);
	}

	return { middleware, diagnostics };
}

// These properties feed metadata. A computed callback name such as [run] needs no projection.
const middlewareFields = new Set([
	"requires",
	"requiresServices",
	"provides",
	"rejects",
	"input",
	"openapi",
]);

/**
 * Whether a contract, or a const object it spreads, has a member that could set
 * requiresPrincipal without Routa reading it: a computed key that cannot be resolved to a
 * different string literal, or an accessor named requiresPrincipal. During metadata extraction,
 * also report computed fields the ordinary property readers would skip.
 */
function mayHidePrincipal(
	cwd: string,
	file: string,
	contract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
	onComputedField?: (field: string) => void,
	seen = new Set<ts.Node>(),
): boolean {
	if (seen.has(contract)) return false;
	seen.add(contract);
	return contract.properties.some((property) => {
		if (ts.isSpreadAssignment(property)) {
			const spread = resolveConstant(cwd, file, property.expression, parser);
			const inner = spread && objectLiteral(spread.expression);
			return inner
				? mayHidePrincipal(cwd, spread.file, inner, parser, onComputedField, seen)
				: false;
		}
		if (ts.isComputedPropertyName(property.name)) {
			const key = resolveConstant(cwd, file, property.name.expression, parser)?.expression;
			if (!key || !ts.isStringLiteralLike(key)) return true;
			if (middlewareFields.has(key.text)) onComputedField?.(key.text);
			return key.text === "requiresPrincipal";
		}
		return (
			(ts.isGetAccessorDeclaration(property) || ts.isSetAccessorDeclaration(property))
			&& propertyName(property.name) === "requiresPrincipal"
		);
	});
}

const principalValues = new WeakMap<ts.ObjectLiteralExpression, ts.Expression | undefined>();

/**
 * The contract's `requiresPrincipal` value, written in place or set by a spread of a const
 * object, so every check that asks whether middleware is a principal guard reads it the same way.
 */
function principalValue(
	cwd: string,
	file: string,
	contract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
	path = new Set<ts.Node>(),
): ts.Expression | undefined {
	// Completed objects are cached, so repeated spreads of one object are read once.
	if (principalValues.has(contract)) return principalValues.get(contract);
	// Entries apply in source order, as at runtime: the last one that sets the flag wins.
	let value: ts.Expression | undefined;
	for (const property of contract.properties) {
		if (ts.isSpreadAssignment(property)) {
			const spread = resolveConstant(cwd, file, property.expression, parser);
			const inner = spread && objectLiteral(spread.expression);
			if (inner && !path.has(inner)) {
				path.add(inner);
				value = principalValue(cwd, spread.file, inner, parser, path) ?? value;
				path.delete(inner);
			}
			continue;
		}
		if (ts.isPropertyAssignment(property) && propertyName(property.name) === "requiresPrincipal")
			value = property.initializer;
		else if (
			ts.isShorthandPropertyAssignment(property)
			&& propertyName(property.name) === "requiresPrincipal"
		)
			value = property.name as ts.Identifier;
	}
	principalValues.set(contract, value);
	return value;
}

/**
 * Whether an exported value is plainly not a middleware contract: a settings object or registry,
 * an array, a function, a call taking a function, or a helper factory called with no options.
 * Those exports keep their earlier meaning even when they mention a guard.
 */
function notMiddleware(
	cwd: string,
	file: string,
	value: ts.Expression,
	parser: ts.SourceFileParser,
): boolean {
	const shape = unwrapExpression(resolveConstant(cwd, file, value, parser)?.expression ?? value);
	return (
		ts.isObjectLiteralExpression(shape)
		|| ts.isArrayLiteralExpression(shape)
		|| ts.isArrowFunction(shape)
		|| ts.isFunctionExpression(shape)
		|| (ts.isCallExpression(shape)
			&& ((shape.arguments.length === 0
				&& (coreCall(shape, "createAuthorizationMiddleware") !== undefined
					|| coreCall(shape, "createMiddleware") !== undefined))
				|| shape.arguments.some((argument) => {
					const inner = unwrapExpression(argument);
					return ts.isArrowFunction(inner) || ts.isFunctionExpression(inner);
				})))
	);
}

/**
 * The `createMiddleware({ ... })` argument behind each discovered middleware and the file that
 * declares it. Route files record middleware they import under their own path, and middleware
 * files record the names they export, so `file` on the metadata is not always where the contract
 * lives. Kept beside the metadata so it never reaches generated files.
 */
const middlewareContracts = new WeakMap<MiddlewareMetadata, MiddlewareSource>();

/** Where a discovered middleware's contract lives, and what Routa could not read from it. */
type MiddlewareSource = {
	file: string;
	contract: ts.ObjectLiteralExpression;
	/** Whether it was declared with createAuthorizationMiddleware. */
	authorization?: boolean;
	/** Where its rejects come from, when not the contract's own `rejects`. */
	denial?: Denial;
	providesUnresolved: boolean;
	/** Why its requirement interface cannot be read, when it has one. */
	requirementDiagnostics: Diagnostic[];
};

/**
 * Finds the contract a discovered middleware was read from, so its rejects can be checked like
 * route outcomes.
 *
 * @param middleware - Middleware metadata from route discovery
 * @returns The declaring file and `createMiddleware` argument, or `undefined` for other metadata
 */
export function middlewareContract(middleware: MiddlewareMetadata): MiddlewareSource | undefined {
	return middlewareContracts.get(middleware);
}

/**
 * Extracts middleware metadata declared in a route file.
 *
 * @param cwd - The project root directory.
 * @param routeFile - The route file path relative to `cwd`.
 * @returns The route-level middleware list and per-method middleware lists.
 */
export function parseRouteFileMiddleware(
	cwd: string,
	routeFile: string,
	parser: ts.SourceFileParser,
	authentication: AuthenticationMetadata | undefined,
): {
	route: MiddlewareMetadata[];
	methods: Record<string, MiddlewareMetadata[]>;
	unresolved: string[];
	diagnostics: Diagnostic[];
} {
	const sourceFile = parseTypeScriptFile(join(cwd, routeFile), parser);
	const parsed = readRouteFile(sourceFile);
	const diagnostics: Diagnostic[] = [];

	if (!parsed) {
		return { route: [], methods: {}, unresolved: [], diagnostics };
	}

	const read = middlewareReader(cwd, parser);
	const route: MiddlewareMetadata[] = [];
	const methods: Record<string, MiddlewareMetadata[]> = {};
	const unresolved: string[] = [];
	// `from` is the module the entry is written in: the route file, or a module whose const
	// middleware array it uses. Placement and metadata stay with the route file.
	const metadataForMiddleware = (
		expression: ts.Expression,
		from = routeFile,
	): MiddlewareMetadata | undefined => {
		const resolved = resolveConstant(cwd, from, expression, parser);
		const guard =
			requireAuthMiddleware(expression, from, authentication, {
				file: routeFile,
				name: "requireAuth",
			})
			?? (resolved
				&& requireAuthMiddleware(resolved.expression, resolved.file, authentication, {
					file: routeFile,
					name: "requireAuth",
				}));

		if (guard) {
			diagnostics.push(...guard.diagnostics);
			return guard.metadata;
		}

		const target = resolved ?? mutableMiddleware(cwd, from, expression, parser);
		if (!target) return;
		const declaration = read(target.expression, target.file);
		if (!declaration) return;
		if (
			!resolved
			&& (declaration.authorization
				|| principalValue(cwd, target.file, declaration.contract, parser))
		)
			return;
		const node = unwrapExpression(expression);
		const helper =
			ts.isCallExpression(node) && ts.isCallExpression(unwrapExpression(node.expression))
				? callName(unwrapExpression(node.expression) as ts.CallExpression)
				: undefined;
		const name = ts.isIdentifier(node)
			? node.text
			: (callName(node) ?? (declaration.authorization ? helper : undefined) ?? "createMiddleware");
		return middlewareMetadata(cwd, parser, routeFile, name, declaration, target.file);
	};

	// The effective `middleware` member, with the runtime's precedence: the last of
	// `middleware: list`, `{ middleware }`, a const computed key, or a spread of a const object
	// that sets it. A getter, or a spread Routa cannot follow after a known list, could change
	// the chain, so it is reported instead.
	type MiddlewareList = { list: ts.Expression; from: string };
	// "unknown": a spread Routa cannot read may set the list; "unreadable": it may replace a
	// known list, so the effective chain cannot be read.
	type Effective = MiddlewareList | "unknown" | "unreadable" | undefined;
	const summaries = new Map<ts.ObjectLiteralExpression, Effective>();
	const effectiveList = (
		object: ts.ObjectLiteralExpression,
		from: string,
		path: Set<ts.Node>,
	): Effective => {
		// Completed objects are cached, so repeated spreads of one object are read once.
		if (summaries.has(object)) return summaries.get(object);
		let effective: Effective;
		const after = (contributed: Effective): Effective => {
			if (contributed === undefined) return effective;
			if (contributed === "unknown")
				return typeof effective === "object" || effective === "unreadable"
					? "unreadable"
					: "unknown";
			return contributed;
		};
		for (const property of object.properties) {
			if (ts.isSpreadAssignment(property)) {
				const spread = resolveConstant(cwd, from, property.expression, parser);
				const inner = spread && objectLiteral(spread.expression);
				if (inner && !path.has(inner)) {
					// Only the active path counts as a cycle; a repeated spread is read again.
					path.add(inner);
					effective = after(effectiveList(inner, spread.file, path));
					path.delete(inner);
				} else if (!inner) {
					effective = after("unknown");
				}
				continue;
			}
			let named = propertyName(property.name);
			if (named === undefined && ts.isComputedPropertyName(property.name)) {
				const key = resolveConstant(cwd, from, property.name.expression, parser)?.expression;
				if (!key || !ts.isStringLiteralLike(key)) {
					// A key Routa cannot read may be middleware.
					effective = after("unknown");
					continue;
				}
				named = key.text;
			}
			if (named !== "middleware") continue;
			let value: ts.Expression | undefined;
			if (ts.isPropertyAssignment(property)) value = property.initializer;
			else if (ts.isShorthandPropertyAssignment(property)) value = property.name as ts.Identifier;
			if (!value) {
				effective = "unreadable";
				continue;
			}
			const found = resolveConstant(cwd, from, value, parser);
			effective =
				found && ts.isArrayLiteralExpression(found.expression)
					? { list: found.expression, from: found.file }
					: { list: value, from };
		}
		summaries.set(object, effective);
		return effective;
	};
	const middlewareLists = (object: ts.ObjectLiteralExpression): MiddlewareList[] => {
		const effective = effectiveList(object, routeFile, new Set());
		if (effective === "unreadable") {
			unresolved.push("middleware");
			return [];
		}
		// A spread Routa cannot read with no known list keeps its earlier meaning: no list.
		return typeof effective === "object" ? [effective] : [];
	};

	for (const { list, from } of middlewareLists(parsed.root)) {
		const expressions = middlewareExpressions(list);
		unresolved.push(...expressions.unresolved);

		for (const expression of expressions.resolved) {
			const metadata = metadataForMiddleware(expression, from);

			if (metadata) {
				route.push(metadata);
			} else {
				unresolved.push(expression.getText());
			}
		}
	}

	for (const [method, routeContract] of parsed.contracts) {
		const entries: MiddlewareMetadata[] = [];

		for (const { list, from } of middlewareLists(routeContract)) {
			const expressions = middlewareExpressions(list);
			unresolved.push(...expressions.unresolved);

			for (const expression of expressions.resolved) {
				const metadata = metadataForMiddleware(expression, from);

				if (metadata) {
					entries.push(metadata);
				} else {
					unresolved.push(expression.getText());
				}
			}
		}

		methods[method] = entries;
	}

	return { route, methods, unresolved, diagnostics };
}

/**
 * Extracts string literals from an object property's array value.
 *
 * @param source - The object literal to read from
 * @param property - The property name to inspect
 * @returns The string values found in the property's array, or an empty array when the property is missing or not an array of strings
 */
function stringArrayProperty(source: ts.ObjectLiteralExpression, property: string): string[] {
	const item = objectProperty(source, property);
	const list = item && unwrapExpression(item.initializer);

	if (!list || !ts.isArrayLiteralExpression(list)) {
		return [];
	}

	return list.elements.flatMap((element) => {
		const expression = unwrapExpression(element);
		return ts.isStringLiteralLike(expression) ? [expression.text] : [];
	});
}

/**
 * A `let` or `var` binding written directly as a middleware call, local or imported, which V0
 * reads as ordinary middleware. Principal guards and aliases still need `const`.
 */
function mutableMiddleware(
	cwd: string,
	file: string,
	expression: ts.Expression,
	parser: ts.SourceFileParser,
): { file: string; expression: ts.Expression } | undefined {
	const node = unwrapExpression(expression);
	if (!ts.isIdentifier(node)) return;
	const binding = localBinding(cwd, file, node.getSourceFile(), node.text, parser);
	const value = binding === "none" ? undefined : binding.value;
	return binding !== "none"
		&& value
		&& ts.isExpression(value)
		&& ts.isCallExpression(unwrapExpression(value))
		? { file: binding.file, expression: value }
		: undefined;
}

/**
 * Creates metadata for a middleware declaration and remembers the contract it was read from.
 *
 * @param declarationFile - The file that declares the contract, which differs from `file` for
 *   middleware a route file imports
 * @returns Middleware metadata including its source file, name, required context keys and
 *   services, provided context keys and types, and rejected keys.
 */
function middlewareMetadata(
	cwd: string,
	parser: ts.SourceFileParser,
	file: string,
	name: string,
	declaration: MiddlewareDeclaration,
	declarationFile: string,
): MiddlewareMetadata {
	const { contract } = declaration;
	const provides = middlewareProvides(cwd, declarationFile, contract, parser);
	const requirement = declaration.requirement
		? requirementContract(cwd, declaration.requirement, parser)
		: { diagnostics: [] };
	const inferred = middlewareNextProvidesTypes(contract);
	const principal = principalValue(cwd, declarationFile, contract, parser);
	const diagnostics: Diagnostic[] = [...requirement.diagnostics];
	const report = (code: string, message: string, suggestion: string) =>
		diagnostics.push({ code, message, suggestion, file: declarationFile, severity: "error" });
	const hidden = mayHidePrincipal(cwd, declarationFile, contract, parser, (field) => {
		if (!principal && !declaration.authorization)
			report(
				"ROUTA_MIDDLEWARE_UNRESOLVED",
				`Cannot read the computed ${field} field of middleware ${name}.`,
				`Write ${field} as a plain property.`,
			);
	});
	if (
		hidden
		|| (principal && unwrapExpression(principal).kind !== ts.SyntaxKind.TrueKeyword)
		|| (!principal
			&& contract.properties.some(
				(p) => !ts.isSpreadAssignment(p) && propertyName(p.name) === "requiresPrincipal",
			))
	) {
		report(
			"ROUTA_PRINCIPAL_UNRESOLVED",
			hidden
				? `${name} uses a computed key or an accessor Routa cannot read, which could set requiresPrincipal.`
				: `requiresPrincipal on ${name} must be literal true.`,
			hidden
				? "Write each contract field as a plain property."
				: "Write requiresPrincipal: true or omit it.",
		);
	}
	// A guard's contract facts must be plain properties. Routa reads none of computed keys,
	// accessors or spreads as contract fields, and treating them as absent would misdescribe the
	// guard, such as its requires. A spread that sets requiresPrincipal is still detected here.
	if (
		(principal || declaration.authorization)
		&& contract.properties.some(
			(p) =>
				ts.isGetAccessorDeclaration(p)
				|| ts.isSetAccessorDeclaration(p)
				|| ts.isSpreadAssignment(p)
				|| ts.isComputedPropertyName(p.name),
		)
	)
		report(
			declaration.authorization ? "ROUTA_AUTHORIZATION_UNRESOLVED" : "ROUTA_MIDDLEWARE_UNRESOLVED",
			`Cannot read every contract field of principal guard ${name}: it uses a computed key, an accessor or a spread.`,
			"Write each field, such as action, requires and denial, as a plain property.",
		);
	const requiresValue = propertyValue(contract, "requires");
	const requiresList = requiresValue && unwrapExpression(requiresValue);
	if (
		(principal || declaration.authorization)
		&& requiresList
		&& (!ts.isArrayLiteralExpression(requiresList)
			|| requiresList.elements.some(
				(element) => !ts.isStringLiteralLike(unwrapExpression(element)),
			))
	)
		report(
			"ROUTA_MIDDLEWARE_UNRESOLVED",
			`The requires of principal guard ${name} must be an array of string literals.`,
			'Write requires: ["order"] in place, optionally with as const.',
		);
	const action = declaration.authorization && propertyValue(contract, "action");
	const literal = action
		? resolveConstant(cwd, declarationFile, action, parser)?.expression
		: undefined;
	const label = literal && ts.isStringLiteralLike(literal) ? literal.text : undefined;
	if (
		declaration.authorization
		&& contract.properties.some(
			(p) => !ts.isSpreadAssignment(p) && propertyName(p.name) === "action",
		)
		&& !label?.trim()
	)
		report(
			"ROUTA_AUTHORIZATION_ACTION",
			`Authorization action on ${name} needs a nonblank literal.`,
			"Write a public action string or omit action.",
		);
	const denial = declaration.authorization
		? authorizationDenial(cwd, declarationFile, contract, parser, report)
		: ordinaryDenial(cwd, declarationFile, contract, parser);
	const metadata: MiddlewareMetadata = {
		...((principal || declaration.authorization) && { requiresPrincipal: true, declarationFile }),
		file,
		name,
		requires: stringArrayProperty(contract, "requires"),
		...(requirement.services && { requiresServices: requirement.services }),
		provides: provides.keys,
		providesTypes: Object.fromEntries(
			provides.keys.map((provided) => [
				provided,
				provides.types[provided] ?? inferred[provided] ?? "unknown",
			]),
		),
		rejects:
			typeof denial === "string"
				? [{ type: "authorizationDenied", status: 403, source: `@routa-ts/core#${denial}` }]
				: middlewareRejects(
						cwd,
						denial?.file ?? declarationFile,
						denial?.record ?? contract,
						parser,
						typeof denial === "object" ? denial.name : undefined,
					),
		security: middlewareSecurity(contract),
		permissions: declaration.authorization
			? label
				? [label]
				: []
			: middlewarePermissions(contract),
	};

	middlewareContracts.set(metadata, {
		file: declarationFile,
		contract,
		...(declaration.authorization && { authorization: true }),
		...(denial && { denial }),
		providesUnresolved: provides.unresolved,
		requirementDiagnostics: diagnostics,
	});
	return metadata;
}

/** A core default denial, or the object, and its file, whose `rejects` a guard declares. */
export type Denial =
	| "authorizationDenied"
	| "authorizationDeniedHead"
	| { file: string; record: ts.ObjectLiteralExpression; name?: string | undefined };

/** Whether a denial object has a spread or computed member, which can replace its `rejects`. */
function mayReplaceRejects(record: ts.ObjectLiteralExpression): boolean {
	return record.properties.some(
		(property) => ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name),
	);
}

/**
 * `X.rejects` where X is a core default denial, or a `const` object, possibly imported or
 * aliased, whose `rejects` is written in place or is another such reference, such as a custom
 * denial an ordinary middleware shares with a guard.
 *
 * @param seen - The objects already followed, so consts that refer to each other end
 */
function sharedRejects(
	cwd: string,
	file: string,
	value: ts.Expression,
	parser: ts.SourceFileParser,
	seen: ReadonlySet<ts.Node> = new Set(),
): Denial | undefined {
	const found = resolveConstant(cwd, file, value, parser);
	const reference = found?.expression;
	if (!reference || !ts.isPropertyAccessExpression(reference) || reference.name.text !== "rejects")
		return;
	const owner = resolveConstant(
		cwd,
		found.file,
		reference.expression,
		parser,
		"preserve-reference",
	);
	const core = resolvedCoreName(
		cwd,
		parser,
		owner?.file ?? found.file,
		owner?.expression ?? reference.expression,
	);
	if (core === "authorizationDenied" || core === "authorizationDeniedHead") return core;
	const record = objectLiteral(owner?.expression);
	const rejects = record && objectProperty(record, "rejects");
	if (!owner || !record || !rejects || mayReplaceRejects(record) || seen.has(record)) return;
	return objectLiteral(rejects.initializer)
		? { file: owner.file, record, name: owner.name }
		: sharedRejects(cwd, owner.file, rejects.initializer, parser, new Set([...seen, record]));
}

/** The denial an ordinary middleware's `rejects` shares, when it names one. */
function ordinaryDenial(
	cwd: string,
	file: string,
	contract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
): Denial | undefined {
	const rejects = propertyValue(contract, "rejects");
	return rejects && sharedRejects(cwd, file, rejects, parser);
}

/**
 * Reads a helper's `denial`: omitted or a core default, or an object literal, written in place or
 * a const it names, with a `rejects` object declaring exactly one rejection. The result is opaque.
 */
function authorizationDenial(
	cwd: string,
	file: string,
	contract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
	report: (code: string, message: string, suggestion: string) => void,
): Denial | undefined {
	const value = propertyValue(contract, "denial");
	// A getter, method or other member Routa cannot read is not an omitted denial.
	const declared = contract.properties.some(
		(property) => !ts.isSpreadAssignment(property) && propertyName(property.name) === "denial",
	);
	if (!value && !declared) return "authorizationDenied";
	if (!value) {
		report(
			"ROUTA_AUTHORIZATION_DENIAL",
			"Authorization denial must be a property Routa can read.",
			"Write denial: as a property with a value, not a getter or method.",
		);
		return undefined;
	}
	const found = resolveConstant(cwd, file, value, parser, "preserve-reference");
	const core = resolvedCoreName(cwd, parser, found?.file ?? file, found?.expression ?? value);
	if (core === "authorizationDenied" || core === "authorizationDeniedHead") return core;
	const record = objectLiteral(found?.expression);
	const rejects = record && objectProperty(record, "rejects");
	const shared =
		found && rejects && !objectLiteral(rejects.initializer)
			? sharedRejects(cwd, found.file, rejects.initializer, parser)
			: undefined;
	if (found && record && !mayReplaceRejects(record)) {
		if (typeof shared === "string") return shared;
		const owner = shared ?? { file: found.file, record, name: found.name };
		const entries = objectLiteral(objectProperty(owner.record, "rejects")?.initializer)?.properties;
		if (entries?.length === 1 && !ts.isSpreadAssignment(entries[0]!)) return owner;
	}
	report(
		"ROUTA_AUTHORIZATION_DENIAL",
		"Authorization denial must be authorizationDenied, authorizationDeniedHead, or an object whose rejects declares exactly one rejection in place.",
		"Pass authorizationDenied or authorizationDeniedHead itself, or write the denial as an object literal, or a const naming one, with rejects: { name: { status, ... } } or the rejects of such a const, and result.",
	);
	return undefined;
}

function middlewareOpenApi(
	contract: ts.ObjectLiteralExpression,
): ts.ObjectLiteralExpression | undefined {
	const property = objectProperty(contract, "openapi");
	return property ? objectLiteral(property.initializer) : undefined;
}

function middlewarePermissions(contract: ts.ObjectLiteralExpression): string[] {
	const openapi = middlewareOpenApi(contract);
	return openapi ? stringArrayProperty(openapi, "permissions") : [];
}

function middlewareSecurity(contract: ts.ObjectLiteralExpression): Array<Record<string, string[]>> {
	const openapi = middlewareOpenApi(contract);
	const property = openapi && objectProperty(openapi, "security");
	const expression = property && unwrapExpression(property.initializer);
	if (!expression || !ts.isArrayLiteralExpression(expression)) return [];
	return expression.elements.flatMap((element) => {
		const object = objectLiteral(element);
		if (!object) return [];
		return [
			Object.fromEntries(
				objectProperties(object).flatMap((item) => {
					const name = propertyName(item.name);
					const value = unwrapExpression(item.initializer);
					return name && ts.isArrayLiteralExpression(value)
						? [
								[
									name,
									value.elements.flatMap((entry) =>
										ts.isStringLiteralLike(entry) ? [entry.text] : [],
									),
								],
							]
						: [];
				}),
			),
		];
	});
}

function middlewareRejects(
	cwd: string,
	file: string,
	contract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
	/** The `const` that declares `contract`, which identifies rejects written in place in it. */
	owner?: string,
): MiddlewareRejectMetadata[] {
	const item = objectProperty(contract, "rejects");
	const rejects = item ? objectLiteral(item.initializer) : undefined;

	if (!rejects) {
		return [];
	}

	return outcomeEntries(cwd, file, rejects, parser).flatMap(
		({ name: type, outcome: reject, declaration }) => {
			if (!reject || type === undefined) {
				return [];
			}

			const statusProperty = objectProperty(reject, "status");
			// propertyValue also reads a shorthand `schema`, which a shared reject const often uses.
			const schema = propertyValue(reject, "schema");
			const descriptionProperty = objectProperty(reject, "description");
			const description = descriptionProperty && unwrapExpression(descriptionProperty.initializer);
			const status = statusProperty ? numericValue(statusProperty.initializer) : undefined;

			if (status === undefined) {
				return [];
			}

			return [
				{
					type,
					...((declaration ?? owner) && {
						source: declaration ?? `${file}#${owner}.rejects.${type}`,
					}),
					status,
					...(description && ts.isStringLiteralLike(description)
						? { description: description.text }
						: {}),
					...(schema ? { schema: schema.getText() } : {}),
				},
			];
		},
	);
}

/**
 * Extracts the context keys and value types provided by a middleware contract.
 *
 * `provides` may be an object literal or a `const` object literal it names, declared locally or
 * imported. Anything else, including spreads and computed keys, is reported as unresolved rather
 * than read as providing nothing.
 *
 * @param file - The module that declares the contract, relative to `cwd`
 * @returns The provided keys, their inferred types, and whether the declaration could be read
 */
function middlewareProvides(
	cwd: string,
	file: string,
	contract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
): {
	keys: string[];
	types: Record<string, string>;
	unresolved: boolean;
} {
	const value = propertyValue(contract, "provides");

	if (!value) {
		return { keys: [], types: {}, unresolved: false };
	}

	const expression = unwrapExpression(value);
	const provides = ts.isIdentifier(expression)
		? boundDeclaration(cwd, file, expression.text, parser, objectLiteral)?.contract
		: objectLiteral(expression);
	const entries = provides?.properties.map((property) => {
		const name =
			ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)
				? propertyName(property.name)
				: undefined;

		return name === undefined
			? undefined
			: ([
					name,
					ts.isPropertyAssignment(property) ? zodType(property.initializer) : "unknown",
				] as const);
	});

	if (!entries || entries.some((entry) => entry === undefined)) {
		return { keys: [], types: {}, unresolved: true };
	}

	const resolved = entries as ReadonlyArray<readonly [string, string]>;
	return {
		keys: resolved.map(([key]) => key),
		types: Object.fromEntries(resolved),
		unresolved: false,
	};
}

/**
 * Infers context value types supplied to the middleware's `next()` call.
 *
 * @returns A record mapping each context key to its inferred type.
 */
function middlewareNextProvidesTypes(contract: ts.ObjectLiteralExpression): Record<string, string> {
	const nextCtx = middlewareNextContext(contract);

	if (!nextCtx) {
		return {};
	}

	const inputTypes = middlewareInputTypes(contract);
	const result: Record<string, string> = {};

	for (const property of objectProperties(nextCtx)) {
		const name = propertyName(property.name);

		if (name) {
			result[name] = typeForExpression(property.initializer, inputTypes);
		}
	}

	return result;
}

/**
 * Finds the context object passed to `next()` in a middleware's `run` function.
 *
 * @param contract - The middleware contract object.
 * @returns The first object literal passed to `next()`, or `undefined` if none is found.
 */
function middlewareNextContext(
	contract: ts.ObjectLiteralExpression,
): ts.ObjectLiteralExpression | undefined {
	const run = objectProperty(contract, "run");

	if (!run) {
		return;
	}

	let context: ts.ObjectLiteralExpression | undefined;

	const visit = (node: ts.Node): void => {
		if (context) {
			return;
		}

		if (ts.isCallExpression(node) && callName(node) === "next" && node.arguments[0] !== undefined) {
			context = objectLiteral(node.arguments[0]);
			return;
		}

		ts.forEachChild(node, visit);
	};

	visit(run.initializer);
	return context;
}

/**
 * Infers input field types declared by a middleware contract.
 *
 * @param contract - Middleware contract object literal
 * @returns A map of `location.field` paths to inferred type strings
 */
function middlewareInputTypes(contract: ts.ObjectLiteralExpression): Map<string, string> {
	const input = objectProperty(contract, "input");
	const inputObject = input ? objectLiteral(input.initializer) : undefined;
	const result = new Map<string, string>();

	if (!inputObject) {
		return result;
	}

	for (const location of objectProperties(inputObject)) {
		const locationName = propertyName(location.name);
		const schema = zodObjectShape(location.initializer);

		if (!locationName || !schema) {
			continue;
		}

		for (const property of objectProperties(schema)) {
			const name = propertyName(property.name);

			if (!name) {
				continue;
			}

			result.set(`${locationName}.${name}`, zodType(property.initializer));
		}
	}

	return result;
}

/** A middleware declaration: its contract object, and the requirement interface it was given. */
type MiddlewareDeclaration = {
	authorization?: boolean;
	/** Read through a renamed core import, such as `createMiddleware as define`, which V0 ignored in folder files. */
	renamed?: boolean;
	contract: ts.ObjectLiteralExpression;
	/** The `Requirements` type argument of `createMiddleware<Requirements>()`, and its module. */
	requirement?: { file: string; type: ts.TypeNode } | undefined;
};

/**
 * Reads middleware declarations: `createMiddleware({ ... })`, and the typed helper form, either
 * `defineCacheMiddleware({ ... })` where the helper is a `const` or relative import bound to
 * `createMiddleware<CacheRequirements>()`, or the inline `createMiddleware<CacheRequirements>()({ ... })`.
 * Neither runs the module.
 */
function middlewareReader(
	cwd: string,
	parser: ts.SourceFileParser,
): DeclarationReader<MiddlewareDeclaration> {
	return (expression, file) => {
		const unwrapped = unwrapExpression(expression);
		const contract = ts.isCallExpression(unwrapped) && objectLiteral(unwrapped.arguments[0]);

		if (!contract) {
			return;
		}

		if (callsCoreFactory(cwd, parser, file, unwrapped, "createAuthorizationMiddleware"))
			return { contract, authorization: true };
		if (coreCall(unwrapped, "createMiddleware")) {
			return callName(unwrapped) === "createMiddleware"
				? { contract }
				: { contract, renamed: true };
		}

		// A bound helper is identified before the textual createMiddleware fallback, so a local
		// helper that happens to be named createMiddleware keeps its real contract.
		const requirement = middlewareRequirement(cwd, file, unwrapped.expression, parser);
		if (!requirement && callName(unwrapped) === "createMiddleware") {
			return { contract };
		}
		return (
			requirement && {
				contract,
				requirement,
				...(requirement.authorization && { authorization: true }),
			}
		);
	};
}

/**
 * Extracts middleware expressions from an expression or middleware array literal.
 *
 * Spread elements are reported as unresolved because their contents run at
 * runtime but cannot be statically analyzed.
 *
 * @param expression - The expression to inspect
 * @returns The resolvable expressions and descriptions of unresolved entries
 */
function middlewareExpressions(expression: ts.Expression): {
	resolved: ts.Expression[];
	unresolved: string[];
} {
	const unwrapped = unwrapExpression(expression);

	if (ts.isArrayLiteralExpression(unwrapped)) {
		const resolved: ts.Expression[] = [];
		const unresolved: string[] = [];

		for (const element of unwrapped.elements) {
			if (ts.isSpreadElement(element)) {
				unresolved.push(element.getText());
			} else {
				resolved.push(element as ts.Expression);
			}
		}

		return { resolved, unresolved };
	}

	return { resolved: [unwrapped], unresolved: [] };
}
