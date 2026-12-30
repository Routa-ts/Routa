import { realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { isAsserted, unwrapExpression } from "./ast.js";
import { localBinding } from "./declarations.js";
import { exportedReference, generatedSpecifier } from "./services.js";
import * as ts from "./typescript.js";
import { zodType } from "./zod-types.js";

/** The type generated metadata gives one provided key. */
export type ProvidedType = {
	type: string;
	/** Whether part of the type is `unknown` because generated types cannot name it. */
	unnamed: boolean;
	/** Whether the type is read from inline Zod calls alone, without a named schema. */
	inline: boolean;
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
	let inline = true;
	// The text of each private const, or `undefined` while it is being read, so recursion ends.
	const constants = new Map<ts.Node, string | undefined>();
	const read = (expression: ts.Expression, from: string): string =>
		zodType(expression, (part) => {
			inline = false;
			const reference = schemaReference(cwd, from, part, parser);
			if (reference) return `import("@routa-ts/core").SchemaOutput<${reference}>`;

			const output = outputType(cwd, from, part, parser);
			if (typeof output === "string") return output;

			// A private const can still hold parts another module can name.
			const constant = privateConstant(cwd, from, part, parser);
			if (constant && !constants.has(constant.value)) {
				constants.set(constant.value, undefined);
				const written = read(constant.value, constant.file);
				constants.set(constant.value, written.length > maxWrittenText ? undefined : written);
			}
			const text = constant && constants.get(constant.value);
			if (text !== undefined) return text;

			unnamed ||= output !== undefined;
			return undefined;
		});

	const type = read(schema, file);
	return { type, unnamed, inline };
}

/**
 * The `const` in the same module a name refers to, with its initializer. Returns `undefined` for a
 * `const` with a type annotation, because its initializer does not say its type.
 */
function privateConstant(
	cwd: string,
	file: string,
	name: ts.Expression,
	parser: ts.SourceFileParser,
): { file: string; value: ts.Expression } | undefined {
	if (!ts.isIdentifier(name)) return;
	const binding = localBinding(cwd, file, name.getSourceFile(), name.text, parser);
	if (binding === "none" || !binding.value || !ts.isExpression(binding.value)) return;
	const declaration = binding.value.parent;
	return ts.isVariableDeclaration(declaration)
		&& !declaration.type
		&& declaration.parent.flags & ts.NodeFlags.Const
		? { file: binding.file, value: binding.value }
		: undefined;
}

/** The `typeof` query for a schema another module can name, such as `Report` or `schemas.Report`. */
function schemaReference(
	cwd: string,
	file: string,
	expression: ts.Expression,
	parser: ts.SourceFileParser,
): string | undefined {
	// A cast changes the schema's type, so the value it names no longer says it.
	if (isAsserted(expression)) return;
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

		const written = typeNames(checker, output);
		if (!written) return { unnamed: true };

		let unnamed = false;
		const text = checker
			.typeToString(output, undefined, typeText)
			.replace(/import\("([^"]+)"\)\.([\w$]+)/g, (_import, module: string, name: string) => {
				const specifier = moduleSpecifier(cwd, module, name);
				unnamed ||= specifier === undefined;
				return `import(${JSON.stringify(specifier)}).${name}`;
			});
		// A name without an import must be a type parameter the text declares, or mean the same global
		// type outside this module.
		const meansTheSame = (name: string) => {
			// The checker does not say what a type parameter defaults to, which can be a type of this
			// module with the name of a global type or of another function's type parameter.
			if (checker.resolveName(name, ts.SymbolFlags.Type, schema, true)) return false;
			const ids = written.names.get(name);
			if (!ids) return written.parameters.has(name);
			const global = checker.resolveName(name, ts.SymbolFlags.Type);
			return global !== undefined && [...ids].every((id) => id === global.id);
		};
		return unnamed || !bareNames(text).every(meansTheSame) ? { unnamed: true } : text;
	});
}

/** How deep TypeScript writes objects out before it writes `any` instead. */
const maxWrittenDepth = 10;

/** How many types a written type may repeat before Routa refers to the schemas it is made of. */
const maxWrittenTypes = 5000;

/** How long the text of a private `const` may be before Routa asks to export its schema. */
const maxWrittenText = 100_000;

/** The names a type is written with. */
type WrittenNames = {
	/** The symbol ids of the types each name means. */
	names: Map<string, Set<number>>;
	/** The type parameters its generic functions declare. */
	parameters: Set<string>;
};

/**
 * The names a type is written with. Returns `undefined` for a type TypeScript cannot write out: an
 * object without a name that refers to itself or is nested too deep, whose text says `any`, a
 * `unique symbol`, or an object whose index type its own keys break. A type that would repeat its parts too often is not written out either.
 */
function typeNames(checker: ts.Checker, root: ts.Type): WrittenNames | undefined {
	const names = new Map<string, Set<number>>();
	const parameters = new Set<string>();
	/** How many types each type is written with, and how many objects deep it goes. */
	const sizes = new Map<number, { count: number; height: number }>();
	/** The types being read, from the root to the current one. */
	const path = new Set<number>();
	let depth = 0;
	/** The deepest object read so far in the type being read. */
	let deepest = 0;
	const add = ({ name, id }: { name: string; id: number }) =>
		names.set(name, (names.get(name) ?? new Set()).add(id));
	const total = (types: ReadonlyArray<ts.Type | undefined>): number | undefined => {
		let sum = 1;
		for (const type of types) {
			const count = type ? visit(type) : 1;
			if (count === undefined || sum + count > maxWrittenTypes) return;
			sum += count;
		}
		return sum;
	};
	const visit = (type: ts.Type): number | undefined => {
		if (path.has(type.id)) {
			// TypeScript writes a type that refers to itself by its alias, or as `any` without one.
			const alias = type.getAliasSymbol();
			if (alias) add(alias);
			return alias && 1;
		}
		const known = sizes.get(type.id);
		if (known) {
			// It can fit where it was first read and still be too deep here.
			if (depth + known.height > maxWrittenDepth) return;
			deepest = Math.max(deepest, depth + known.height);
			return known.count;
		}
		const before = deepest;
		deepest = depth;
		path.add(type.id);
		const written = count(type);
		path.delete(type.id);
		if (written !== undefined) sizes.set(type.id, { count: written, height: deepest - depth });
		deepest = Math.max(before, deepest);
		return written;
	};
	const count = (type: ts.Type): number | undefined => {
		if (type.flags & ts.TypeFlags.UniqueESSymbol) return;

		const alias = type === root ? undefined : type.getAliasSymbol();
		if (alias) {
			add(alias);
			return total(type.getAliasTypeArguments());
		}

		if (type.isUnionType() || type.isIntersectionType()) return total(type.getTypes());

		const symbol = type.getSymbol();
		if (
			symbol
			&& symbol.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface | ts.SymbolFlags.Enum)
		) {
			add(symbol);
			return isReference(type) ? total(checker.getTypeArguments(type)) : 1;
		}

		if (!type.isObjectType()) return 1;
		if (isReference(type)) return total(checker.getTypeArguments(type));
		if (depth >= maxWrittenDepth) return;

		const properties = checker
			.getPropertiesOfType(type)
			.map((item) => checker.getTypeOfSymbol(item));
		const indexes = checker.getIndexInfosOfType(type);
		// `.catchall()` can infer an index type its own keys break, which has no valid text.
		const broken = indexes.some(
			({ keyType, valueType }) =>
				keyType.flags & ts.TypeFlags.String
				&& properties.some((item) => item && !checker.isTypeAssignableTo(item, valueType)),
		);
		if (broken) return;

		const signatures = [ts.SignatureKind.Call, ts.SignatureKind.Construct].flatMap((kind) =>
			checker.getSignaturesOfType(type, kind),
		);
		const generics = signatures.flatMap((signature) => signature.getTypeParameters());
		for (const generic of generics) {
			const symbol = generic.getSymbol();
			if (symbol) parameters.add(symbol.name);
		}

		depth += 1;
		deepest = Math.max(deepest, depth);
		const written = total([
			...properties,
			...indexes.map((item) => item.valueType),
			...generics.map((generic) => checker.getConstraintOfTypeParameter(generic)),
			...signatures.flatMap((signature) => [
				...signature.parameters.map((_, index) => checker.getParameterType(signature, index)),
				checker.getReturnTypeOfSignature(signature),
			]),
		]);
		depth -= 1;
		return written;
	};

	return visit(root) === undefined ? undefined : { names, parameters };
}

function isReference(type: ts.Type): type is ts.TypeReference {
	return type.isObjectType() && (type.objectFlags & ts.ObjectFlags.Reference) !== 0;
}

const typeKeywords = new Set(
	"any asserts bigint boolean extends false infer is keyof never new null number object readonly string symbol this true typeof undefined unique unknown void".split(
		" ",
	),
);

/** The type names in type text that it neither imports nor uses as a key or parameter name. */
function bareNames(text: string): string[] {
	const names = text
		.replace(/import\("[^"]*"\)(\.[\w$]+)+/g, " ")
		.replace(/"(?:[^"\\]|\\.)*"/g, " ")
		.replace(/`(?:[^`\\]|\\.)*`/g, (template) =>
			Array.from(template.matchAll(/\$\{([^}]*)\}/g), ([, type]) => type).join(" "),
		)
		.matchAll(/(?<![\w$.])([A-Za-z_$][\w$]*)(?!\??:|[\w$(])/g);
	return Array.from(names, ([, name]) => name!).filter((name) => !typeKeywords.has(name));
}

/** The names Zod exports for types its schemas' outputs use, which live in its internal modules. */
const zodTypes = new Set(["$brand", "JSONType"]);

/**
 * How `.routa/` imports a type TypeScript finds in `module`: a path without an extension for a
 * file, or the name of an ambient module such as `node:stream`. Returns `undefined` for a type in a
 * package, whose public import Routa does not know.
 */
function moduleSpecifier(cwd: string, module: string, name: string): string | undefined {
	if (!isAbsolute(module)) return module.startsWith(".") ? undefined : module;
	if (/\/node_modules\/zod\//.test(module) && zodTypes.has(name)) return "zod";
	for (const root of [cwd, realpathSync(cwd)]) {
		const file = relative(root, module);
		if (!file.startsWith("..") && !file.includes("node_modules")) {
			return generatedSpecifier(`${file}.ts`);
		}
	}
}
