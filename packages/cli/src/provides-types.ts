import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { unwrapExpression } from "./ast.js";
import { resolveConstant } from "./declarations.js";
import { exportedReference, generatedSpecifier } from "./services.js";
import * as ts from "./typescript.js";
import { zodType } from "./zod-types.js";

/** The type generated metadata gives one provided key. */
export type ProvidedType = {
	type: string;
	/** Whether part of the type is `unknown` because generated types cannot name it. */
	unnamed: boolean;
};

/**
 * The output type of a schema a middleware's `provides` declares, as source text for
 * `.routa/routes.gen.ts`. An inline schema is read from its Zod calls. A schema another module can
 * name, imported or exported, becomes a reference to its output. Any other schema, such as a
 * private `const`, is written out as TypeScript infers it.
 *
 * @param file - The module the schema is written in, relative to `cwd`
 */
export function providedType(
	cwd: string,
	file: string,
	schema: ts.Expression,
	parser: ts.SourceFileParser,
): ProvidedType {
	let unnamed = false;
	const seen = new Set<ts.Node>();
	const read = (expression: ts.Expression, from: string): string =>
		zodType(expression, (part) => {
			const reference = schemaReference(cwd, from, part, parser);
			if (reference) return `import("@routa-ts/core").SchemaOutput<${reference}>`;

			const output = outputType(cwd, from, part, parser);
			if (typeof output === "string") return output;

			// A private const can still hold parts another module can name.
			const constant = ts.isIdentifier(part) && resolveConstant(cwd, from, part, parser);
			if (constant && !seen.has(constant.expression)) {
				seen.add(constant.expression);
				return read(constant.expression, constant.file);
			}

			unnamed ||= output !== undefined;
			return undefined;
		});

	const type = read(schema, file);
	return { type, unnamed };
}

/** The `typeof` query for a schema another module can name, such as `Report` or `schemas.Report`. */
function schemaReference(
	cwd: string,
	file: string,
	expression: ts.Expression,
	parser: ts.SourceFileParser,
): string | undefined {
	const node = unwrapExpression(expression);

	if (ts.isIdentifier(node)) {
		return exportedReference(cwd, file, node.text, parser);
	}

	const owner =
		ts.isPropertyAccessExpression(node) && schemaReference(cwd, file, node.expression, parser);
	return owner ? `${owner}[${JSON.stringify(node.name.text)}]` : undefined;
}

const typeText =
	ts.NodeBuilderFlags.NoTruncation
	| ts.NodeBuilderFlags.InTypeAlias
	| ts.NodeBuilderFlags.UseFullyQualifiedType;

/**
 * A Zod schema's output type written out, with types from project modules as imports relative to
 * `.routa/`. Returns `{ unnamed: true }` when it uses a type private to a module or a package, and
 * `undefined` when TypeScript cannot resolve the schema, which `tsc` reports.
 */
function outputType(
	cwd: string,
	file: string,
	schema: ts.Expression,
	parser: ts.SourceFileParser,
): string | { unnamed: true } | undefined {
	return parser.withChecker(join(cwd, file), (checker) => {
		const member = (type: ts.Type | undefined, name: string) => {
			const property = type && checker.getPropertyOfType(type, name);
			return property && checker.getTypeOfSymbol(property);
		};
		const output = member(member(checker.getTypeAtLocation(schema), "_zod"), "output");
		if (!output || output.isErrorType()) return;
		// `any` would turn off checks in handlers.
		if (output.flags & ts.TypeFlags.Any) return "unknown";

		const node = checker.typeToTypeNode(output, undefined, typeText);
		if (!node || !namesGlobalTypes(checker, node)) return { unnamed: true };

		let unnamed = false;
		const text = checker
			.typeToString(output, undefined, typeText)
			.replace(/import\("([^"]+)"\)/g, (_import, module: string) => {
				const specifier = projectSpecifier(cwd, module);
				unnamed ||= specifier === undefined;
				return `import(${JSON.stringify(specifier)})`;
			});
		return unnamed ? { unnamed: true } : text;
	});
}

/** Whether every type a type node names without an import is global, such as `Date`. */
function namesGlobalTypes(checker: ts.Checker, node: ts.Node): boolean {
	if (ts.isTypeQueryNode(node)) return false;
	if (ts.isTypeReferenceNode(node)) {
		const root = ts.isIdentifier(node.typeName) ? node.typeName : undefined;
		if (!root || !checker.resolveName(root.text, ts.SymbolFlags.Type)) return false;
	}
	return ts.forEachChild(node, (child) => !namesGlobalTypes(checker, child) || undefined) !== true;
}

/** How `.routa/` imports a project module TypeScript names by its path without an extension. */
function projectSpecifier(cwd: string, module: string): string | undefined {
	for (const root of [cwd, realpathSync(cwd)]) {
		const file = relative(root, module);
		if (!file.startsWith("..") && !file.includes("node_modules")) {
			return generatedSpecifier(`${file}.ts`);
		}
	}
}
