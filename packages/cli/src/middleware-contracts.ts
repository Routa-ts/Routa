import { join } from "node:path";
import { authorizationProblem } from "@routa-ts/contract-rules";
import {
	callName,
	coreCall,
	isUndefined,
	objectLiteral,
	objectProperties,
	objectProperty,
	propertyName,
	propertyValue,
	unwrapExpression,
} from "./ast.js";
import {
	type AuthenticationMetadata,
	type MiddlewareConstructor,
	referencedPackage,
	referencesMiddleware,
	requireAuthMiddleware,
} from "./authentication.js";
import {
	boundDeclaration,
	defaultExportModules,
	defaultExportValue,
	localBinding,
	type DeclarationReader,
	isPackageSpecifier,
	moduleExports,
	packageSource,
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
	mayHoldConfigMember,
	middlewareRequirement,
	requirementContract,
} from "./services.js";
import * as ts from "./typescript.js";
import { providedType } from "./provides-types.js";
import { typeForExpression, zodObjectShape, zodType } from "./zod-types.js";

/** A folder `middleware.ts` file's middleware, in export order, and what Routa reports about it. */
export type FolderMiddleware = { middleware: MiddlewareMetadata[]; diagnostics: Diagnostic[] };

/**
 * Reads the middleware a folder `middleware.ts` exports, in export order: `createMiddleware`
 * contracts, authorization guards, and `requireAuth` guards, each written as a call, bound to a
 * `const`, or re-exported through relative imports.
 *
 * Routa runs only the exports it reads. An export it cannot read whose type is a middleware
 * contract is an error, so no middleware leaves the chain silently; any other export, such as a
 * schema, a setting, or a factory function, is left alone.
 *
 * Each entry names the middleware file and the name it exports, which the runtime can import
 * even when the declaration is private to another module or exported under an alias.
 *
 * @param cwd - Project root used to resolve `file`.
 * @param file - Path to the middleware file relative to `cwd`.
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
	const exports = moduleExports(cwd, file, sourceFile, parser).map((exported) => {
		const value = exported.value && ts.isExpression(exported.value) ? exported.value : undefined;
		const alias = !!value && ts.isIdentifier(unwrapExpression(value));
		const target =
			value
			&& (resolveConstant(cwd, exported.file, value, parser)
				?? mutableMiddleware(cwd, exported.file, value, parser));
		return {
			...exported,
			alias,
			/** Exported through `let` or `var`, so code can reassign it after Routa reads it. */
			mutable: !!value && reassignable(value),
			target,
			declaration: target && read(target.expression, target.file),
		};
	});
	// Middleware exported directly keeps its place in the chain. An alias of it, or a default export
	// of it, is a second name for middleware that already runs.
	const running = new Set(
		exports.flatMap((item) => (item.declaration && !item.alias ? [item.declaration.contract] : [])),
	);
	const isGuard = ({ contract, authorization }: MiddlewareDeclaration, from: string) =>
		authorization
		|| principalValue(cwd, from, contract, parser) !== undefined
		|| mayHidePrincipal(cwd, from, contract, parser);
	const settled = new Set<string>();

	for (const { exportedName: name, alias, mutable, target, declaration } of exports) {
		if (!target) continue;
		const constant = !mutable && !reassignable(target.expression);
		const guard =
			constant
			&& requireAuthMiddleware(target.expression, target.file, authentication, { file, name });

		if (guard) {
			middleware.push(guard.metadata);
			diagnostics.push(...guard.diagnostics);
			settled.add(name);
			continue;
		}

		if (!declaration) continue;
		const ordinary = !isGuard(declaration, target.file);

		if (alias && ordinary && running.has(declaration.contract)) {
			settled.add(name);
			continue;
		}

		// A `let` or `var` written directly as an ordinary middleware call is still read.
		if (constant || (ordinary && !alias)) {
			middleware.push(middlewareMetadata(cwd, parser, file, name, declaration, target.file));
			running.add(declaration.contract);
			settled.add(name);
		}
	}

	const defaultExport = sourceFile.statements.find(
		(statement): statement is ts.ExportAssignment =>
			ts.isExportAssignment(statement) && !statement.isExportEquals,
	);
	const defaultTarget =
		defaultExport && resolveConstant(cwd, file, defaultExport.expression, parser);
	const defaultDeclaration = defaultTarget && read(defaultTarget.expression, defaultTarget.file);

	if (
		defaultDeclaration
		&& running.has(defaultDeclaration.contract)
		&& !isGuard(defaultDeclaration, defaultTarget.file)
	)
		settled.add("default");

	for (const { name, kind: typeKind } of exportedKinds(cwd, file, sourceFile, parser, settled)) {
		if (typeKind === "other") continue;
		const exported = exports.find((item) => item.exportedName === name);
		const source =
			name === "default" && defaultExport
				? { file, node: defaultExport.expression }
				: exported?.value || exported?.from
					? { file: exported.file, node: exported.value ?? exported.from }
					: defaultSource(cwd, exported ?? { file, name }, parser);
		// Where the type says nothing, the way the value is written still can.
		const kind =
			typeKind === "unknown" || typeKind === "unresolved"
				? ((source.node && writtenKind(cwd, source.file, source.node, parser)) ?? typeKind)
				: typeKind;
		if (kind === "other") continue;
		const builds = (constructor: MiddlewareConstructor | "requiresPrincipal") =>
			source.node !== undefined
			&& referencesMiddleware(cwd, source.file, source.node, parser, constructor);
		const constructor = middlewareConstructors.find(builds);
		// A list or registry of requireAuth() guards leaves the routes below public.
		if (kind === "holder" && !builds("requireAuth")) continue;
		const certain = kind !== "unknown" && kind !== "unresolved";
		// A type that says nothing leaves the source, which may reach code Routa does not read. `tsc`
		// reports a value from a package it cannot resolve, whatever the value is.
		const origin =
			source.node === undefined || kind === "unresolved"
				? undefined
				: certain
					? ts.isIdentifier(source.node)
						? packageSource(cwd, source.file, source.node.text, parser)
						: undefined
					: referencedPackage(cwd, source.file, source.node, parser);
		const specifiers =
			exported?.package !== undefined
				? [exported.package]
				: origin !== undefined
					? [origin]
					: exported || name === "default"
						? []
						: wildcardPackages(sourceFile);

		// A type that says nothing counts as middleware only where the source builds some, or where
		// Routa does not read the source.
		if (
			!certain
			&& specifiers.length === 0
			&& !constructor
			&& !builds("requiresPrincipal")
			// An export whose source Routa cannot find could be anything.
			&& (source.node !== undefined || kind === "unresolved")
		)
			continue;

		diagnostics.push(
			unreadExport(file, name, {
				specifiers,
				certain,
				mutable: exported?.mutable ?? false,
				constructor: constructor ?? "createMiddleware",
			}),
		);
	}

	return { middleware, diagnostics };
}

/** Guards first, so an export that builds several reports the one that protects its routes. */
const middlewareConstructors: readonly MiddlewareConstructor[] = [
	"requireAuth",
	"createAuthorizationMiddleware",
	"createMiddleware",
];

/** Why a folder export that is middleware is not in the chain, and how to export it instead. */
function unreadExport(
	file: string,
	name: string,
	{
		specifiers,
		certain,
		mutable,
		constructor: kind,
	}: {
		/** The packages or path aliases it may come from. */
		specifiers: readonly string[];
		/** Whether its type is a middleware contract, rather than one that does not say. */
		certain: boolean;
		mutable: boolean;
		constructor: MiddlewareConstructor;
	},
): Diagnostic {
	const error = (code: string, message: string, suggestion: string): Diagnostic => ({
		code,
		severity: "error",
		file,
		message,
		suggestion,
	});

	const from = specifiers.map((specifier) => JSON.stringify(specifier)).join(" or ");

	if (!certain && kind === "createMiddleware")
		return error(
			"ROUTA_MIDDLEWARE_UNRESOLVED",
			`Export ${name}${from && ` from ${from}`} may be middleware. Its type does not say, so Routa cannot tell whether it should run.`,
			"Give the export its real type. If it is middleware, write it as export const guard = createMiddleware({ ... }), with the contract in place. If it is not, you can also export it from another file.",
		);

	if (from)
		return error(
			"ROUTA_MIDDLEWARE_UNRESOLVED",
			`Export ${name} is middleware from ${from}, a package or path alias. Routa reads middleware contracts only through relative imports, so it would not run.`,
			"Declare the contract in this project, such as in src/middleware/, and export it through a relative path. Its run can call the package's functions.",
		);

	const code = {
		requireAuth: "ROUTA_AUTH_REQUIREMENT_UNRESOLVED",
		createAuthorizationMiddleware: "ROUTA_AUTHORIZATION_UNRESOLVED",
		createMiddleware: "ROUTA_MIDDLEWARE_UNRESOLVED",
	}[kind];
	const example = {
		requireAuth: 'requireAuth({ schemes: ["userToken"] }), with scheme names written inline',
		createAuthorizationMiddleware: "createAuthorizationMiddleware({ ... })",
		createMiddleware: "createMiddleware({ ... })",
	}[kind];

	if (name === "default")
		return error(
			code,
			"The default export is middleware. Routa reads only named exports, so it would not run.",
			`Export it by name, such as export const ${kind === "requireAuth" ? "signedIn" : "guard"} = ${example}.`,
		);

	if (kind === "requireAuth")
		return error(
			code,
			`${file} exports ${name}, which builds a requireAuth() guard routa check cannot read, so the guard would not run.`,
			`Export a literal call, such as export const ${name} = ${example}.`,
		);

	if (mutable)
		return error(
			code,
			`Middleware ${name} is exported through let or var, so it can be reassigned after Routa reads it.`,
			`Export ${name} with const.`,
		);

	return error(
		code,
		`Export ${name} is middleware Routa cannot read, so it would not run.`,
		`Write it as export const ${name} = ${example}, with the contract in place, or re-export a const declared that way through a relative import. Do not export it if it is not meant to run.`,
	);
}

/** Whether a value initializes a `let` or `var` binding, which code can reassign. */
function reassignable(value: ts.Node): boolean {
	return (
		ts.isVariableDeclaration(value.parent) && (value.parent.parent.flags & ts.NodeFlags.Const) === 0
	);
}

/** The value behind an export that another project module declares as its default export. */
function defaultSource(
	cwd: string,
	{ file, name }: { file: string; name: string },
	parser: ts.SourceFileParser,
): { file: string; node: ts.Node | undefined } {
	const source = parseTypeScriptFile(join(cwd, file), parser);
	const [module, ...others] = defaultExportModules(cwd, file, source, name);
	// A module that re-exports several defaults does not say which one this is.
	return module === undefined || others.length > 0
		? { file, node: undefined }
		: { file: module, node: defaultExportValue(parseTypeScriptFile(join(cwd, module), parser)) };
}

/** The packages and path aliases a module's `export *` names, whose exports Routa cannot follow. */
function wildcardPackages(sourceFile: ts.SourceFile): string[] {
	return sourceFile.statements.flatMap((statement) =>
		ts.isExportDeclaration(statement)
		&& !statement.exportClause
		&& statement.moduleSpecifier
		&& ts.isStringLiteral(statement.moduleSpecifier)
		&& isPackageSpecifier(statement.moduleSpecifier.text)
			? [statement.moduleSpecifier.text]
			: [],
	);
}

/**
 * Every value a module exports, default and `export *` included, and what its type says. The names
 * in `settled` are left out, because reading a type can be slow.
 */
function exportedKinds(
	cwd: string,
	file: string,
	sourceFile: ts.SourceFile,
	parser: ts.SourceFileParser,
	settled: ReadonlySet<string>,
): Array<{ name: string; kind: ExportKind }> {
	return (
		parser.withChecker(join(cwd, file), (checker) => {
			const module = checker.getSymbolAtLocation(sourceFile);
			return (module ? checker.getExportsOfModule(module) : []).flatMap((exported) => {
				const symbol =
					exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
				const { name } = exported;
				if (settled.has(name)) return [];
				if (checker.isUnknownSymbol(symbol)) return [{ name, kind: "unresolved" as const }];
				if (!(symbol.flags & ts.SymbolFlags.Value)) return [];
				const type = checker.getTypeOfSymbol(symbol);
				return [{ name, kind: type ? exportKind(checker, type) : ("unresolved" as const) }];
			});
		}) ?? []
	);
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
 * What an export's type says about it:
 *
 * - `middleware`: a middleware contract
 * - `unknown`: nothing useful, such as `any`, `object`, or an object a contract could be assigned to
 * - `unresolved`: TypeScript cannot resolve it, such as a value from a missing package
 * - `holder`: an object that is not a contract but could hold one, such as a list or a registry
 * - `other`: a function or a primitive
 */
type ExportKind = "middleware" | "unknown" | "unresolved" | "holder" | "other";

const exportKinds: readonly ExportKind[] = [
	"middleware",
	"unknown",
	"unresolved",
	"holder",
	"other",
];

const contractMembers = new Set(["run", "requiresPrincipal", ...middlewareFields]);

/** Reads {@link ExportKind} from a type. A union is the first kind any of its members is. */
function exportKind(checker: ts.Checker, type: ts.Type): ExportKind {
	if (type.isErrorType()) return "unresolved";
	if (type.flags & (ts.TypeFlags.AnyOrUnknown | ts.TypeFlags.NonPrimitive)) return "unknown";

	if (type.isUnionType()) {
		const members = (type.getTypes() ?? []).map((member) => exportKind(checker, member));
		return exportKinds.find((kind) => members.includes(kind)) ?? "other";
	}

	if (!type.isObjectType() && !type.isIntersectionType()) return "other";
	if (checker.getSignaturesOfType(type, ts.SignatureKind.Call).length > 0) return "other";

	const call = (name: string, owner: ts.Type) => {
		const property = checker.getPropertyOfType(owner, name);
		const declared = property && checker.getTypeOfSymbol(property);
		const value = declared && checker.getNonNullableType(declared);
		return value ? checker.getSignaturesOfType(value, ts.SignatureKind.Call)[0] : undefined;
	};
	const run = call("run", type);
	const declares = (name: string) => checker.getPropertyOfType(type, name) !== undefined;

	if (run) {
		const args = run.parameters.length > 0 ? checker.getParameterType(run, 0) : undefined;
		if (declares("rejects") || declares("requiresPrincipal") || (args && call("next", args)))
			return "middleware";
	}

	const required = checker
		.getPropertiesOfType(type)
		.filter((property) => !(property.flags & ts.SymbolFlags.Optional));
	return required.every((property) => contractMembers.has(property.name)) ? "unknown" : "holder";
}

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
 * The kind of a value that is written as a function, an array, or an object without `run`. A spread
 * may add `run`, so an object that has one says nothing.
 */
function writtenKind(
	cwd: string,
	file: string,
	value: ts.Node,
	parser: ts.SourceFileParser,
): ExportKind | undefined {
	if (!ts.isExpression(value)) return;
	const shape = unwrapExpression(resolveConstant(cwd, file, value, parser)?.expression ?? value);
	if (ts.isArrowFunction(shape) || ts.isFunctionExpression(shape)) return "other";
	return ts.isArrayLiteralExpression(shape)
		|| (ts.isObjectLiteralExpression(shape)
			&& memberValue(shape, "run") === undefined
			&& !shape.properties.some(ts.isSpreadAssignment))
		? "holder"
		: undefined;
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
	/** The same rejection declaration supplies metadata and schema projection. */
	rejects: RejectSource;
	usesDenial: boolean;
	providesUnresolved: boolean;
	/** The provided keys whose type comes from a named schema. */
	namedProvides: ReadonlySet<string>;
	/** Why its requirement interface cannot be read, when it has one. */
	requirementDiagnostics: Diagnostic[];
	warnings: Diagnostic[];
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
	// "unknown": a member Routa cannot read, whose type declares no list, which matters only when
	// it could replace a known one; "unreadable": the effective chain cannot be read.
	type Effective = MiddlewareList | "unknown" | "unreadable" | undefined;
	const summaries = new Map<ts.ObjectLiteralExpression, Effective>();
	const hides = (kind: "value" | "key", node: ts.Expression, from: string): Effective =>
		mayHoldConfigMember(cwd, parser, { kind, file: from, node }, "middleware")
			? "unreadable"
			: "unknown";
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
					effective = after(hides("value", property.expression, from));
				}
				continue;
			}
			let named = propertyName(property.name);
			if (named === undefined && ts.isComputedPropertyName(property.name)) {
				const key = resolveConstant(cwd, from, property.name.expression, parser)?.expression;
				if (!key || !ts.isStringLiteralLike(key)) {
					effective = after(hides("key", property.name.expression, from));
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
 * The value an object gives a member: the expression of a property or shorthand, `"unreadable"`
 * for a getter or method, or `undefined` when the object does not declare it.
 */
function memberValue(
	object: ts.ObjectLiteralExpression,
	name: string,
): ts.Expression | "unreadable" | undefined {
	const value = propertyValue(object, name);
	const declared = object.properties.some(
		(property) => !ts.isSpreadAssignment(property) && propertyName(property.name) === name,
	);
	return value ?? (declared ? "unreadable" : undefined);
}

/**
 * A list of strings written in place or through `const` bindings, empty for `undefined`. Returns
 * `undefined` for anything else.
 */
function constantStrings(
	cwd: string,
	file: string,
	value: ts.Expression,
	parser: ts.SourceFileParser,
	// Each list is read once. One still being read is `undefined`, so lists that spread each other end.
	lists = new Map<ts.Node, string[] | undefined>(),
): string[] | undefined {
	const list = resolveConstant(cwd, file, value, parser);
	if (list && isUndefined(list.expression)) return [];
	if (!list || !ts.isArrayLiteralExpression(list.expression)) return;
	if (lists.has(list.expression)) return lists.get(list.expression);
	lists.set(list.expression, undefined);
	const items: string[] = [];
	for (const element of list.expression.elements) {
		if (ts.isSpreadElement(element)) {
			const operand = resolveConstant(cwd, list.file, element.expression, parser);
			if (!operand || isUndefined(operand.expression)) return;
			const spread = constantStrings(cwd, list.file, element.expression, parser, lists);
			if (!spread) return;
			items.push(...spread);
			continue;
		}
		const item = resolveConstant(cwd, list.file, element, parser)?.expression;
		if (!item || !ts.isStringLiteralLike(item)) return;
		items.push(item.text);
	}
	lists.set(list.expression, items);
	return items;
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
	const unnamed = provides.unnamed.map((item) => unnamedSchema(name, item));
	diagnostics.push(...unnamed.filter((item) => item.severity === "error"));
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
	const unreadable = (field: string) =>
		report(
			"ROUTA_MIDDLEWARE_UNRESOLVED",
			`Cannot read ${field} of middleware ${name}.`,
			`Write ${field} in place with literal values, or name a const that does.`,
		);
	for (const [index, property] of contract.properties.entries()) {
		// Every spread in a principal guard is already an error.
		if (!ts.isSpreadAssignment(property) || principal || declaration.authorization) continue;
		const later = contract.properties.slice(index + 1);
		for (const field of ["requires", "provides", "input", "openapi"]) {
			if (
				!later.some((item) => !ts.isSpreadAssignment(item) && propertyName(item.name) === field)
				&& mayHoldConfigMember(
					cwd,
					parser,
					{ kind: "value", file: declarationFile, node: property.expression },
					field,
				)
			)
				unreadable(field);
		}
	}
	const requiresValue = memberValue(contract, "requires");
	const requires =
		requiresValue === undefined
			? []
			: requiresValue === "unreadable"
				? undefined
				: constantStrings(cwd, declarationFile, requiresValue, parser);
	if (!requires) unreadable("requires");
	const openapi = middlewareOpenApi(cwd, declarationFile, contract, parser, unreadable);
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
	const rejects = denial ?? { file: declarationFile, record: contract };
	const metadata: MiddlewareMetadata = {
		...((principal || declaration.authorization) && { requiresPrincipal: true, declarationFile }),
		file,
		name,
		requires: requires ?? [],
		...(requirement.services && { requiresServices: requirement.services }),
		provides: provides.keys,
		providesTypes: Object.fromEntries(
			provides.keys.map((provided) => [
				provided,
				provides.types[provided] ?? inferred[provided] ?? "unknown",
			]),
		),
		rejects: middlewareRejects(cwd, rejects, parser),
		security: openapi.security,
		permissions: declaration.authorization ? (label ? [label] : []) : openapi.permissions,
	};

	middlewareContracts.set(metadata, {
		file: declarationFile,
		contract,
		rejects,
		usesDenial: !!declaration.authorization || denial !== undefined,
		providesUnresolved: provides.unresolved,
		namedProvides: provides.named,
		requirementDiagnostics: diagnostics,
		warnings: unnamed.filter((item) => item.severity === "warning"),
	});
	return metadata;
}

/** A core default or the declaration that owns a middleware’s rejection outcomes. */
type RejectSource =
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
): RejectSource | undefined {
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
): RejectSource | undefined {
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
): RejectSource | undefined {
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

/**
 * Reads the security and permissions a contract documents, following `const` bindings. A part it
 * cannot read is reported by name, because OpenAPI would otherwise describe the operation without
 * it.
 */
function middlewareOpenApi(
	cwd: string,
	file: string,
	contract: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
	unreadable: (field: string) => void,
): { security: Array<Record<string, string[]>>; permissions: string[] } {
	const none = { security: [], permissions: [] };
	const value = memberValue(contract, "openapi");
	if (!value) return none;
	const found = value === "unreadable" ? undefined : resolveConstant(cwd, file, value, parser);
	if (found && isUndefined(found.expression)) return none;
	const openapi = objectLiteral(found?.expression);
	if (
		!found
		|| !openapi
		|| openapi.properties.some(
			(property) => ts.isSpreadAssignment(property) || ts.isComputedPropertyName(property.name),
		)
	) {
		unreadable("openapi");
		return none;
	}
	const read = <T>(field: string, list: (value: ts.Expression) => T[] | undefined): T[] => {
		const member = memberValue(openapi, field);
		const items = member && member !== "unreadable" ? list(member) : member && undefined;
		if (member && !items) unreadable(field);
		return items ?? [];
	};
	return {
		security: read("security", (list) => constantSecurity(cwd, found.file, list, parser)),
		permissions: read("permissions", (list) => constantStrings(cwd, found.file, list, parser)),
	};
}

/** OpenAPI security requirements written in place or through `const` bindings, or `undefined`. */
function constantSecurity(
	cwd: string,
	file: string,
	value: ts.Expression,
	parser: ts.SourceFileParser,
): Array<Record<string, string[]>> | undefined {
	const list = resolveConstant(cwd, file, value, parser);
	if (list && isUndefined(list.expression)) return [];
	if (!list || !ts.isArrayLiteralExpression(list.expression)) return;
	const requirements: Array<Record<string, string[]>> = [];
	for (const element of list.expression.elements) {
		const found = resolveConstant(cwd, list.file, element, parser);
		const requirement = objectLiteral(found?.expression);
		if (!found || !requirement) return;
		const schemes: Record<string, string[]> = {};
		for (const property of requirement.properties) {
			const name = ts.isSpreadAssignment(property) ? undefined : propertyName(property.name);
			const member = name === undefined ? undefined : memberValue(requirement, name);
			const scopes =
				member && member !== "unreadable" && constantStrings(cwd, found.file, member, parser);
			if (name === undefined || !scopes) return;
			schemes[name] = scopes;
		}
		requirements.push(schemes);
	}
	return requirements;
}

function middlewareRejects(
	cwd: string,
	source: RejectSource,
	parser: ts.SourceFileParser,
): MiddlewareRejectMetadata[] {
	if (typeof source === "string") {
		const { code: type, status } = authorizationProblem;
		return [{ type, status, source: `@routa-ts/core#${source}` }];
	}
	const { file, record: contract, name: owner } = source;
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

/** A provided schema whose output type generated types cannot name, and where it is written. */
type UnnamedSchema = { key: string; schema: ts.Expression; file: string };

/** Reports a provided key that would be `unknown`: an error for a named schema, which can be exported. */
function unnamedSchema(middleware: string, { key, schema, file }: UnnamedSchema): Diagnostic {
	const value = unwrapExpression(schema);
	const named = ts.isIdentifier(value) || ts.isPropertyAccessExpression(value);
	// `registry.report` is exported through `registry`.
	let owner = value;
	while (ts.isPropertyAccessExpression(owner)) owner = unwrapExpression(owner.expression);
	return {
		code: "ROUTA_MIDDLEWARE_PROVIDES_UNRESOLVED",
		severity: named ? "error" : "warning",
		file,
		message: named
			? `Middleware ${middleware} provides ${key} with schema ${value.getText()}, whose output type generated types cannot name.`
			: `Middleware ${middleware} provides ${key} with an output type generated types cannot name, so ctx.${key} is unknown, in full or in part.`,
		suggestion: named
			? `Export ${owner.getText()} from ${file}.`
			: "Declare the schema as an exported const and name it in provides, or export the type it uses.",
	};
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
	unnamed: UnnamedSchema[];
	named: ReadonlySet<string>;
} {
	const value = propertyValue(contract, "provides");

	if (!value) {
		return { keys: [], types: {}, unresolved: false, unnamed: [], named: new Set() };
	}

	const expression = unwrapExpression(value);
	const bound = ts.isIdentifier(expression)
		? boundDeclaration(cwd, file, expression.text, parser, objectLiteral)
		: undefined;
	const provides = bound?.contract ?? objectLiteral(expression);
	const from = bound?.file ?? file;
	const names = provides?.properties.map((property) =>
		ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)
			? propertyName(property.name)
			: undefined,
	);

	if (!provides || !names || names.includes(undefined)) {
		return { keys: [], types: {}, unresolved: true, unnamed: [], named: new Set() };
	}

	const keys = names as string[];
	const unnamed: UnnamedSchema[] = [];
	const named = new Set<string>();
	const types = keys.map((key) => {
		const schema = propertyValue(provides, key)!;
		const provided = providedType(cwd, from, schema, parser);
		if (provided.unnamed) unnamed.push({ key, schema, file: from });
		if (!provided.inline) named.add(key);
		return [key, provided.type] as const;
	});
	return { keys, types: Object.fromEntries(types), unresolved: false, unnamed, named };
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
			return { contract };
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
