import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	coreExportName,
	isUndefined,
	objectLiteral,
	propertyName,
	resolveImportFile,
	unwrapExpression,
} from "./ast.js";
import * as ts from "./typescript.js";

/**
 * Reads what a declaration's initializer declares, such as the object it passes to its factory,
 * or `undefined` when the declaration is not the kind being looked for. `file` is the module the
 * initializer is written in, relative to the project root.
 */
export type DeclarationReader<T> = (expression: ts.Expression, file: string) => T | undefined;

export type ModuleDeclaration<T = ts.ObjectLiteralExpression> = {
	/** The file that declares the value. */
	file: string;
	/** The declared variable name in `file`. */
	name: string;
	/** The name the inspected module exports it under. */
	exportedName: string;
	/** What the reader read from the declaration. */
	contract: T;
};

/**
 * A name a module exports, and the node that gives its value where Routa can follow it: a
 * variable's initializer, or the function, class, or enum declaration itself.
 */
export type ModuleExport = {
	/** The file that declares the value, or the module whose export Routa could not follow. */
	file: string;
	/** The declared name in `file`. */
	name: string;
	/** The name the inspected module exports it under. */
	exportedName: string;
	/**
	 * Missing when Routa cannot follow the export: a destructured or uninitialized binding, a
	 * re-export from a package, or a name the target module does not export in a form it reads.
	 */
	value?: ts.Node;
	/** For a destructured or uninitialized binding, the declaration it comes from. */
	from?: ts.VariableDeclaration;
	/** The package or path-alias specifier a re-export names, such as `@acme/domain`, which Routa does not follow. */
	package?: string;
};

/**
 * Lists every named runtime export of a module, following its re-exports: `export const`,
 * exported function, class, and enum declarations, names exported later with `export { name }`,
 * named re-exports (aliases included), and `export *`. Interfaces, type aliases, type-only
 * exports, and `export default` statements are left out, so a type never shadows the value a
 * module exports under the same name.
 *
 * Each branch of the walk carries its own copy of the visited files, so a cycle ends the branch
 * that closes it while sibling re-exports of the same module still resolve.
 *
 * @param cwd - The project root directory
 * @param file - The module being inspected
 * @param sourceFile - The parsed TypeScript source file for `file`
 * @returns The exports in declaration order, explicit exports before wildcard ones
 */
export function moduleExports(
	cwd: string,
	file: string,
	sourceFile: ts.SourceFile,
	parser: ts.SourceFileParser,
	seen = new Set<string>(),
): ModuleExport[] {
	if (seen.has(file)) {
		return [];
	}

	seen.add(file);

	const explicit: ModuleExport[] = [];
	const wildcard: ModuleExport[] = [];
	// Every name an `export { … } from` forwards resolves from one export list per target, so a
	// chain of barrels is read once per module instead of once per forwarded name.
	const walked = new Map<string, ModuleExport[]>();
	const walk = (target: string) => {
		let exports = walked.get(target);

		if (!exports) {
			exports = moduleExports(
				cwd,
				target,
				parseTypeScriptFile(join(cwd, target), parser),
				parser,
				new Set(seen),
			);
			walked.set(target, exports);
		}

		return exports;
	};
	const reexport = (
		specifier: string,
		target: string | undefined,
		name: string,
		exportedName: string,
	): ModuleExport => {
		const found = target && walk(target).find((item) => item.exportedName === name);
		return found
			? { ...found, exportedName }
			: { file, name, exportedName, ...(isPackageSpecifier(specifier) && { package: specifier }) };
	};

	for (const statement of sourceFile.statements) {
		if (ts.isVariableStatement(statement)) {
			if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
				for (const declaration of statement.declarationList.declarations) {
					for (const binding of variableBindings(file, declaration)) {
						explicit.push({ ...binding, exportedName: binding.name });
					}
				}
			}
			continue;
		}

		if (
			isValueDeclaration(statement)
			&& hasModifier(statement, ts.SyntaxKind.ExportKeyword)
			&& !hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
		) {
			const name = statement.name!.text;
			explicit.push({ file, name, exportedName: name, value: statement });
			continue;
		}

		if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) {
			continue;
		}

		const specifier =
			statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
				? statement.moduleSpecifier.text
				: undefined;
		const target = specifier === undefined ? undefined : resolveImportFile(cwd, file, specifier);

		if (!statement.exportClause) {
			if (target) {
				wildcard.push(...walk(target).filter((item) => item.exportedName !== "default"));
			}
			continue;
		}

		if (!ts.isNamedExports(statement.exportClause)) {
			continue;
		}

		for (const element of statement.exportClause.elements) {
			if (element.isTypeOnly) {
				continue;
			}

			const exportedName = element.name.text;
			const name = element.propertyName?.text ?? exportedName;

			if (specifier !== undefined) {
				explicit.push(reexport(specifier, target, name, exportedName));
				continue;
			}

			const local = localBinding(cwd, file, sourceFile, name, parser, seen);

			if (local !== "none") {
				explicit.push({ ...local, exportedName });
			}
		}
	}

	const exportedNames = new Set(explicit.map((item) => item.exportedName));
	return [
		...explicit,
		...wildcard.filter((item) => {
			if (exportedNames.has(item.exportedName)) {
				return false;
			}
			exportedNames.add(item.exportedName);
			return true;
		}),
	];
}

/**
 * What a module binds to a top-level name: its own declaration, or the export an import names.
 * Returns `none` for a name that holds no value Routa follows, a namespace or type-only import,
 * and an entry without `value` when Routa cannot follow the binding.
 *
 * @param file - The module that uses the name, relative to `cwd`
 * @param name - The local name in `file`
 */
export function localBinding(
	cwd: string,
	file: string,
	sourceFile: ts.SourceFile,
	name: string,
	parser: ts.SourceFileParser,
	seen = new Set<string>(),
): Omit<ModuleExport, "exportedName"> | "none" {
	let typeOnly = false;

	for (const statement of sourceFile.statements) {
		if (ts.isVariableStatement(statement)) {
			for (const declaration of statement.declarationList.declarations) {
				const binding = variableBindings(file, declaration).find((item) => item.name === name);

				if (binding) {
					return binding;
				}
			}
			continue;
		}

		if (isValueDeclaration(statement) && statement.name?.text === name) {
			return { file, name, value: statement };
		}

		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
			continue;
		}

		const clause = statement.importClause;
		const target = resolveImportFile(cwd, file, statement.moduleSpecifier.text);
		const bindings = clause?.namedBindings;

		if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === name) {
			return "none";
		}

		const imported =
			bindings && ts.isNamedImports(bindings)
				? bindings.elements.find((element) => element.name.text === name)
				: undefined;
		const importedName =
			clause?.name?.text === name
				? "default"
				: (imported?.propertyName?.text ?? imported?.name.text);

		if (importedName === undefined) {
			continue;
		}

		if (clause?.phaseModifier === ts.SyntaxKind.TypeKeyword || imported?.isTypeOnly) {
			// The module can still declare a value with the type's name.
			typeOnly = true;
			continue;
		}

		const found =
			target
			&& moduleExports(
				cwd,
				target,
				parseTypeScriptFile(join(cwd, target), parser),
				parser,
				new Set(seen),
			).find((item) => item.exportedName === importedName);
		const specifier = statement.moduleSpecifier.text;
		// Keep the package an import names, so a barrel that imports then exports a binding
		// reports it like a direct re-export does.
		return found || { file, name, ...(isPackageSpecifier(specifier) && { package: specifier }) };
	}

	return typeOnly ? "none" : { file, name };
}

/**
 * Resolves exported declarations from a module and its re-exports, as {@link moduleExports}
 * lists them, keeping the variables whose initializer `read` reads.
 *
 * @param cwd - The project root directory
 * @param file - The module being inspected
 * @param sourceFile - The parsed TypeScript source file for `file`
 * @returns Declarations found in the module graph, explicit exports before wildcard ones
 */
export function exportedDeclarations<T>(
	cwd: string,
	file: string,
	sourceFile: ts.SourceFile,
	parser: ts.SourceFileParser,
	read: DeclarationReader<T>,
): ModuleDeclaration<T>[] {
	return moduleExports(cwd, file, sourceFile, parser).flatMap((item) => {
		const contract =
			item.value && ts.isExpression(item.value) ? read(item.value, item.file) : undefined;
		return contract
			? [{ file: item.file, name: item.name, exportedName: item.exportedName, contract }]
			: [];
	});
}

/** The names a variable declaration binds, each with its initializer when it binds a plain name. */
function variableBindings(
	file: string,
	declaration: ts.VariableDeclaration,
): Array<Omit<ModuleExport, "exportedName">> {
	if (ts.isIdentifier(declaration.name)) {
		const name = declaration.name.text;
		return [
			declaration.initializer
				? { file, name, value: declaration.initializer }
				: { file, name, from: declaration },
		];
	}

	const names: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isBindingElement(node) && node.name && ts.isIdentifier(node.name)) {
			names.push(node.name.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(declaration.name);
	return names.map((name) => ({ file, name, from: declaration }));
}

/** A top-level declaration other than a variable's that binds a runtime value to its name. */
function isValueDeclaration(
	statement: ts.Statement,
): statement is ts.FunctionDeclaration | ts.ClassDeclaration | ts.EnumDeclaration {
	return (
		(ts.isFunctionDeclaration(statement)
			|| ts.isClassDeclaration(statement)
			|| ts.isEnumDeclaration(statement))
		&& statement.name !== undefined
	);
}

/**
 * Maps named imports to their source module and exported name.
 *
 * @param cwd - The project root directory.
 * @param file - The file containing the import declarations.
 * @param sourceFile - The parsed TypeScript source file.
 * @returns A map from local import names to the resolved module file and imported name.
 */
export function namedImportMap(
	cwd: string,
	file: string,
	sourceFile: ts.SourceFile,
): Map<string, { file: string; name: string }> {
	const imports = new Map<string, { file: string; name: string }>();

	for (const { local, imported, specifier } of namedImports(sourceFile)) {
		const target = resolveImportFile(cwd, file, specifier);

		if (target) {
			imports.set(local, { file: target, name: imported });
		}
	}

	return imports;
}

/**
 * Names the package or path alias a module's local binding comes from, when the module imports it
 * from one directly or from a relative module whose re-exports lead to one. Routa reads contracts from the project's
 * source and follows only relative imports, so diagnostics name this specifier as the cause.
 *
 * @param file - The module that uses the name, relative to `cwd`
 * @param name - The local name in `file`
 * @returns The specifier, such as `@acme/domain`, or `undefined`
 */
export function packageSource(
	cwd: string,
	file: string,
	name: string,
	parser: ts.SourceFileParser,
): string | undefined {
	const found = namedImports(parseTypeScriptFile(join(cwd, file), parser)).find(
		(item) => item.local === name,
	);

	if (!found) {
		return undefined;
	}

	if (isPackageSpecifier(found.specifier)) {
		return found.specifier;
	}

	const target = resolveImportFile(cwd, file, found.specifier);
	return target
		? moduleExports(cwd, target, parseTypeScriptFile(join(cwd, target), parser), parser).find(
				(item) => item.exportedName === found.imported,
			)?.package
		: undefined;
}

/** A module's named imports: each local name, the name it imports, and the module specifier. */
function namedImports(
	sourceFile: ts.SourceFile,
): Array<{ local: string; imported: string; specifier: string }> {
	return sourceFile.statements.flatMap((statement) =>
		ts.isImportDeclaration(statement)
		&& ts.isStringLiteral(statement.moduleSpecifier)
		&& statement.importClause?.namedBindings
		&& ts.isNamedImports(statement.importClause.namedBindings)
			? statement.importClause.namedBindings.elements.map((element) => ({
					local: element.name.text,
					imported: element.propertyName?.text ?? element.name.text,
					specifier: (statement.moduleSpecifier as ts.StringLiteral).text,
				}))
			: [],
	);
}

/** The package a module imports `name` from in any form: named, default, or a whole namespace. */
export function importedPackage(sourceFile: ts.SourceFile, name: string): string | undefined {
	for (const statement of sourceFile.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
			continue;
		const clause = statement.importClause;
		const bindings = clause?.namedBindings;
		const binds =
			clause?.name?.text === name
			|| (bindings !== undefined
				&& (ts.isNamespaceImport(bindings)
					? bindings.name.text === name
					: bindings.elements.some((element) => element.name.text === name)));
		if (binds && isPackageSpecifier(statement.moduleSpecifier.text))
			return statement.moduleSpecifier.text;
	}
}

/**
 * The value a module exports as default, which {@link moduleExports} leaves out: the expression of
 * `export default`, or the function or class declared with it.
 */
export function defaultExportValue(sourceFile: ts.SourceFile): ts.Node | undefined {
	for (const statement of sourceFile.statements) {
		if (ts.isExportAssignment(statement) && !statement.isExportEquals) return statement.expression;
		if (
			(ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement))
			&& hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
		)
			return statement;
	}
}

/**
 * The project modules whose default export a module binds to `name`: through `import name from` or
 * `import { default as name } from`, or, for the name `default`, through `export { default as other } from`.
 */
export function defaultExportModules(
	cwd: string,
	file: string,
	sourceFile: ts.SourceFile,
	name: string,
): string[] {
	return sourceFile.statements.flatMap((statement) => {
		if (
			!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))
			|| !statement.moduleSpecifier
			|| !ts.isStringLiteral(statement.moduleSpecifier)
		)
			return [];
		const binds = ts.isImportDeclaration(statement)
			? statement.importClause?.name?.text === name
				|| (statement.importClause?.namedBindings !== undefined
					&& ts.isNamedImports(statement.importClause.namedBindings)
					&& statement.importClause.namedBindings.elements.some(
						(element) => element.name.text === name && element.propertyName?.text === "default",
					))
			: name === "default"
				&& statement.exportClause !== undefined
				&& ts.isNamedExports(statement.exportClause)
				&& statement.exportClause.elements.some(
					(element) => (element.propertyName ?? element.name).text === "default",
				);
		return binds ? (resolveImportFile(cwd, file, statement.moduleSpecifier.text) ?? []) : [];
	});
}

/** The project module `import * as name` binds to `name`, or `undefined` for any other name. */
export function namespaceModule(
	cwd: string,
	file: string,
	sourceFile: ts.SourceFile,
	name: string,
): string | undefined {
	for (const statement of sourceFile.statements) {
		if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier))
			continue;
		const bindings = statement.importClause?.namedBindings;
		if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === name)
			return resolveImportFile(cwd, file, statement.moduleSpecifier.text);
	}
}

/**
 * The module specifier a default import binds `name` from in `file`, such as `../errors.js` for
 * `import notFound from "../errors.js"`, or `undefined` when `name` is not a default import.
 */
export function defaultImportSource(
	cwd: string,
	file: string,
	name: string,
	parser: ts.SourceFileParser,
): string | undefined {
	for (const statement of parseTypeScriptFile(join(cwd, file), parser).statements) {
		if (
			ts.isImportDeclaration(statement)
			&& ts.isStringLiteral(statement.moduleSpecifier)
			&& statement.importClause?.name?.text === name
		) {
			return statement.moduleSpecifier.text;
		}
	}

	return undefined;
}

export function isPackageSpecifier(specifier: string): boolean {
	return !specifier.startsWith(".") && !specifier.startsWith("/");
}

/**
 * Resolves an imported binding to the declaration that defines it, following re-export chains
 * and aliases.
 *
 * @param source - The imported module and the name it exports the value under
 * @param read - Reads the declarations that count, such as `createMiddleware` calls
 * @returns The declaring file, declared name, and what `read` read, or `undefined` when unresolved
 */
export function exportedDeclaration<T>(
	cwd: string,
	source: { file: string; name: string },
	parser: ts.SourceFileParser,
	read: DeclarationReader<T>,
): ModuleDeclaration<T> | undefined {
	const targetAst = parseTypeScriptFile(join(cwd, source.file), parser);
	return exportedDeclarations(cwd, source.file, targetAst, parser, read).find(
		(item) => item.exportedName === source.name,
	);
}

/**
 * Finds the `const` declaration a module binds to a name, whether the module declares it or
 * imports it, and reads it. Imports follow relative modules and re-export chains.
 *
 * @param file - The module that uses the name, relative to `cwd`
 * @param name - The local name in `file`
 * @returns The declaring file, declared name, and what `read` read, or `undefined`
 */
export function boundDeclaration<T>(
	cwd: string,
	file: string,
	name: string,
	parser: ts.SourceFileParser,
	read: DeclarationReader<T>,
): ModuleDeclaration<T> | undefined {
	const sourceFile = parseTypeScriptFile(join(cwd, file), parser);
	const local = variableDeclarations(file, sourceFile, false, read).find(
		(item) => item.name === name,
	);

	if (local) {
		return { file, name, exportedName: name, contract: local.contract };
	}

	const source = namedImportMap(cwd, file, sourceFile).get(name);
	return source && exportedDeclaration(cwd, source, parser, read);
}

/**
 * Parses a TypeScript source file.
 *
 * @param file - The file path to read and parse.
 * @returns The parsed TypeScript source file.
 */
export function parseTypeScriptFile(file: string, parser: ts.SourceFileParser): ts.SourceFile {
	return parser.createSourceFile(file, readFileSync(file, "utf8"));
}

/**
 * Collects a source file's declarations that `read` accepts, such as `createMiddleware` calls.
 *
 * @param file - The source file's path relative to the project root, passed to `read`.
 * @param sourceFile - The TypeScript source file to inspect.
 * @param exportedOnly - Whether to include only exported variable declarations.
 * @returns The declared names and what `read` read from each.
 */
function variableDeclarations<T>(
	file: string,
	sourceFile: ts.SourceFile,
	exportedOnly: boolean,
	read: DeclarationReader<T>,
): Array<{ name: string; contract: T }> {
	const declarations: Array<{ name: string; contract: T }> = [];

	for (const statement of sourceFile.statements) {
		if (!ts.isVariableStatement(statement)) {
			continue;
		}

		if (exportedOnly && !hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
			continue;
		}

		for (const declaration of statement.declarationList.declarations) {
			if (!ts.isIdentifier(declaration.name) || !declaration.initializer) {
				continue;
			}

			const contract = read(declaration.initializer, file);

			if (!contract) {
				continue;
			}

			declarations.push({ name: declaration.name.text, contract });
		}
	}

	return declarations;
}

/** Whether a statement carries a modifier, such as `export`. */
function hasModifier(
	statement: ts.Statement & { readonly modifiers?: ts.NodeArray<ts.ModifierLike> },
	kind: ts.SyntaxKind,
): boolean {
	return statement.modifiers?.some((modifier) => modifier.kind === kind) ?? false;
}

/** Follow immutable project bindings without evaluating a declaration or its callbacks. */
export function resolveConstant(
	cwd: string,
	file: string,
	value: ts.Expression,
	parser: ts.SourceFileParser,
	terminal?: "preserve-reference",
) {
	let name: string | undefined;
	let expression = unwrapExpression(value);
	const seen = new Set<string>();
	while (ts.isIdentifier(expression) && !coreExportName(expression)) {
		const key = `${file}#${expression.text}`;
		if (seen.has(key)) return;
		seen.add(key);
		const binding = localBinding(cwd, file, expression.getSourceFile(), expression.text, parser);
		// The global `undefined`, which a module's own binding of that name hides.
		if (isUndefined(expression) && binding !== "none" && !binding.value && !binding.from) break;
		// A barrel can end at a core export without an initializer. Keep the reference
		// in its own module so the checker can resolve its original export name.
		if (terminal === "preserve-reference" && binding !== "none" && !binding.value) break;
		if (
			binding === "none"
			|| !binding.value
			|| !ts.isExpression(binding.value)
			|| !ts.isVariableDeclaration(binding.value.parent)
			|| !(binding.value.parent.parent.flags & ts.NodeFlags.Const)
		)
			return;
		name = binding.name;
		file = binding.file;
		expression = unwrapExpression(binding.value);
	}
	return { file, expression, name };
}

/** One named entry of a `responses` or `rejects` object. */
export type OutcomeEntry = {
	/** Missing for a spread or a computed key. */
	name: string | undefined;
	/** The entry as written, where diagnostics point. */
	property: ts.ObjectLiteralElementLike;
	/** The outcome object: written in place, or the `const` object literal the entry names. */
	outcome: ts.ObjectLiteralExpression | undefined;
	/** The file that declares `outcome`, relative to `cwd`; schemas inside it resolve there. */
	file: string;
	/** The name the entry refers to, when it is not written in place. */
	reference?: string;
	declaration?: string;
};

/**
 * Lists the entries of a route's `responses` or a middleware's `rejects`. An entry is written in
 * place, or names a `const` object literal, as `notFound` or `missing: notFound`, declared in the
 * same file or exported from a project module imported through a relative path. `outcome` is
 * missing when Routa cannot follow the name, such as a package import, or the entry is not an
 * object.
 *
 * @param file - The module that declares the record, relative to `cwd`
 * @param record - The `responses` or `rejects` object literal
 */
export function outcomeEntries(
	cwd: string,
	file: string,
	record: ts.ObjectLiteralExpression,
	parser: ts.SourceFileParser,
): OutcomeEntry[] {
	const named = (
		name: string,
		property: ts.ObjectLiteralElementLike,
		target: ts.Identifier,
	): OutcomeEntry => {
		const found = resolveConstant(cwd, file, target, parser);
		return {
			name,
			property,
			outcome: objectLiteral(found?.expression),
			file: found?.file ?? file,
			reference: target.text,
			...(found?.name && { declaration: `${found.file}#${found.name}` }),
		};
	};

	return record.properties.flatMap((property): OutcomeEntry[] => {
		if (ts.isShorthandPropertyAssignment(property)) {
			const shorthand = propertyName(property.name);
			return [
				shorthand === undefined || !ts.isIdentifier(property.name)
					? { name: undefined, property, outcome: undefined, file }
					: named(shorthand, property, property.name),
			];
		}

		const name = ts.isPropertyAssignment(property) ? propertyName(property.name) : undefined;

		if (!ts.isPropertyAssignment(property)) {
			return [{ name: undefined, property, outcome: undefined, file }];
		}

		if (name === undefined) {
			return [{ name, property, outcome: objectLiteral(property.initializer), file }];
		}

		const inline = objectLiteral(property.initializer);

		if (inline) {
			return [{ name, property, outcome: inline, file }];
		}

		const target = unwrapExpression(property.initializer);
		return [
			ts.isIdentifier(target)
				? named(name, property, target)
				: { name, property, outcome: undefined, file },
		];
	});
}
