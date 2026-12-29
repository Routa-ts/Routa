import type { JsonSchema } from "./contract-schemas.js";

/** One declaration of an input location, and who declares it, such as `middleware withTenant`. */
export type InputDeclaration = { owner: string; schema: JsonSchema };

/** How composition reads component references. */
export type SchemaReferences = {
	/** The schema a `$ref` names, or the schema itself. */
	resolve: (schema: JsonSchema) => JsonSchema;
	/** Text that is equal for parts of schemas that document and accept the same. */
	identity: (part: unknown) => string;
	/** Whether a schema accepts values it does not document, as one with `.catch()` does. */
	acceptsAnything: (schema: JsonSchema) => boolean;
	/** Whether a schema converts values of other JSON types, as `z.coerce.number()` does. */
	coerces: (schema: JsonSchema) => boolean;
};

/**
 * Why declarations of one input have no combined schema: no request satisfies them all, or
 * OpenAPI has no schema that describes the requests that do.
 */
export type InputProblem = {
	kind: "conflict" | "unsupported";
	/** The parameter, or `undefined` for the whole body. */
	name?: string;
	owners: string[];
};

/**
 * Combines the bodies an operation's middleware and route declare. Each schema parses the same
 * JSON on its own at runtime, so the combined schema accepts exactly what every one accepts.
 */
export function combineBodies(
	declarations: readonly InputDeclaration[],
	references: SchemaReferences,
): { schema: JsonSchema; problems: InputProblem[] } {
	const schemas = declarations.map((item) => item.schema);
	const owners = declarations.map((item) => item.owner);
	const problems: InputProblem[] =
		schemas.length < 2 || !unsatisfiable(schemas, references, "json")
			? []
			: // A value every schema reads can still have no JSON type they all document.
				[
					{
						kind: unsatisfiable(schemas, references, "coerced") ? "conflict" : "unsupported",
						owners,
					},
				];

	return { schema: combine(schemas, references), problems };
}

/**
 * Combines the object schemas an operation's middleware and route declare for one parameter
 * location. A parameter is required when any schema requires it. An optional parameter that some
 * schema always refuses is left out, because no accepted request carries it.
 */
export function combineParameters(
	declarations: readonly InputDeclaration[],
	references: SchemaReferences,
): { schema: JsonSchema; problems: InputProblem[] } {
	const [first, ...rest] = declarations;

	if (first && rest.length === 0) {
		const { required: _required, ...optional } = first.schema;
		return {
			schema: references.acceptsAnything(first.schema) ? optional : first.schema,
			problems: [],
		};
	}

	const properties: Record<string, JsonSchema> = {};
	const required: string[] = [];
	const problems: InputProblem[] = [];
	const names = new Set(declarations.flatMap(({ schema }) => Object.keys(propertiesOf(schema))));
	// A location that catches invalid values requires and refuses nothing.
	const strict = declarations.filter(({ schema }) => !references.acceptsAnything(schema));

	for (const name of names) {
		const declared = (from: readonly InputDeclaration[]) =>
			from.flatMap(({ owner, schema }) => {
				const property = propertyOf(schema, name);
				return property === undefined ? [] : [{ owner, schema: property }];
			});
		const constraints = declared(strict).filter(
			({ schema }) => schema === false || !references.acceptsAnything(schema),
		);
		// With no constraint, one documented schema stands for the parameter.
		const parts =
			constraints.length > 0
				? constraints
				: declared(declarations)
						.filter(({ schema }) => schema)
						.slice(0, 1);
		const isRequired = strict.some(({ schema }) => requiredOf(schema).includes(name));
		const owners = parts.map((part) => part.owner);
		const schemas = parts.flatMap((part) => (part.schema ? [part.schema] : []));
		const typed = withoutPlainText(schemas, references);

		if (
			schemas.length < parts.length
			|| (parts.length > 1 && unsatisfiable(typed, references, "text"))
		) {
			if (isRequired) problems.push({ kind: "conflict", name, owners });
			continue;
		}

		// Some text satisfies every schema, but only as values of different JSON types.
		if (parts.length > 1 && unsatisfiable(typed, references, "json")) {
			problems.push({ kind: "unsupported", name, owners });
			continue;
		}

		properties[name] = combine(typed, references);
		if (isRequired) required.push(name);
	}

	return {
		schema: { type: "object", ...(required.length > 0 ? { required } : {}), properties },
		problems,
	};
}

/**
 * One schema that accepts what every schema accepts. Schemas with equal content appear once, and
 * open objects become one object. Anything else, such as a component or a strict object, stays
 * whole under `allOf`. A schema that accepts anything is left out beside one that does not.
 */
function combine(declared: readonly JsonSchema[], references: SchemaReferences): JsonSchema {
	const schemas = declared.filter((schema) => !references.acceptsAnything(schema));

	if (schemas.length < 2) {
		return schemas[0] ?? declared[0]!;
	}

	const byContent = new Map<string, JsonSchema>();
	for (const schema of schemas) {
		const key = references.identity(schema);
		if (!byContent.has(key) || schema.$ref) byContent.set(key, schema);
	}
	const parts = [...byContent.values()];
	for (const schema of [...parts]) {
		// Checked against what is left, so two schemas that imply each other keep one.
		if (parts.some((other) => other !== schema && implies(other, schema, references)))
			parts.splice(parts.indexOf(schema), 1);
	}

	if (parts.length === 1) {
		return parts[0]!;
	}

	const loose = parts.map((part) =>
		loosened(
			part,
			parts.filter((other) => other !== part),
			references,
		),
	);
	// A component that holds such a value is written out, so the value can merge with the others.
	const objects = parts.map((part, index) =>
		loose[index] === part ? part : references.resolve(part),
	);

	if (!objects.every(isOpenObject)) {
		return { allOf: loose };
	}

	const names = new Set(objects.flatMap((part) => Object.keys(propertiesOf(part))));
	const required = [...new Set(objects.flatMap(requiredOf))];
	return {
		type: "object",
		...(required.length > 0 ? { required } : {}),
		properties: Object.fromEntries(
			Array.from(names, (name) => [
				name,
				combine(
					objects.flatMap((part) => {
						const property = propertyOf(part, name);
						return property ? [property] : [];
					}),
					references,
				),
			]),
		),
	};
}

/** Keywords that list schemas the same value is read by. */
const memberKeywords = ["allOf", "anyOf", "oneOf"] as const;

/**
 * A schema whose nested values that accept anything are `{}` where one of `others` constrains the
 * same value. Only the way to those values is written out, so a component without any stays a
 * reference, and a value nothing else constrains keeps its documentation.
 */
function loosened(
	schema: JsonSchema,
	others: readonly JsonSchema[],
	references: SchemaReferences,
	budget = { left: maxCombinations },
): JsonSchema {
	if (others.length === 0 || budget.left-- <= 0) return schema;
	if (references.acceptsAnything(schema)) return {};

	const content = references.resolve(schema);
	const beside = others.flatMap((other) => members(other, references));
	const loosen = (nested: JsonSchema, constraints: ReadonlyArray<JsonSchema | false | undefined>) =>
		loosened(
			nested,
			constraints.filter((item) => typeof item === "object"),
			references,
			budget,
		);
	const changes: JsonSchema = {};

	const properties = propertiesOf(content);
	const looseProperties = Object.entries(properties).map(
		([name, property]) =>
			[
				name,
				loosen(
					property,
					beside.map((other) => propertyOf(other, name)),
				),
			] as const,
	);
	if (looseProperties.some(([name, property]) => property !== properties[name]))
		changes.properties = Object.fromEntries(looseProperties);

	if (typeof content.items === "object") {
		const items = loosen(
			content.items as JsonSchema,
			beside.map((other) => other.items as JsonSchema | undefined),
		);
		if (items !== content.items) changes.items = items;
	}

	if (typeof content.additionalProperties === "object") {
		const values = content.additionalProperties as JsonSchema;
		const loose = loosen(
			values,
			beside.flatMap((other) => [
				...Object.entries(propertiesOf(other)).flatMap(([name, property]) =>
					Object.hasOwn(properties, name) ? [] : [property],
				),
				other.additionalProperties as JsonSchema | false | undefined,
			]),
		);
		if (loose !== values) changes.additionalProperties = loose;
	}

	for (const keyword of memberKeywords) {
		const listed = content[keyword] as JsonSchema[] | undefined;
		const loose = listed?.map((member) => loosen(member, others));
		if (loose?.some((member, index) => member !== listed![index])) changes[keyword] = loose;
	}

	return Object.keys(changes).length > 0 ? { ...content, ...changes } : schema;
}

/** A schema's own keywords, and those of the members it is composed of, each component once. */
function members(
	schema: JsonSchema,
	references: SchemaReferences,
	seen = new Set<unknown>(),
): JsonSchema[] {
	const identity = schema.$ref ?? schema;
	if (seen.has(identity)) return [];
	seen.add(identity);

	const content = references.resolve(schema);
	return [
		content,
		...memberKeywords.flatMap((keyword) =>
			((content[keyword] ?? []) as JsonSchema[]).flatMap((member) =>
				members(member, references, seen),
			),
		),
	];
}

/** Keywords whose meaning depends on the keywords beside them. */
const relativeKeywords = ["additionalProperties", "unevaluatedProperties", "items", "prefixItems"];

/** Whether `schema` repeats every keyword of `weaker`, so `weaker` adds nothing beside it. */
function implies(schema: JsonSchema, weaker: JsonSchema, references: SchemaReferences): boolean {
	return Object.entries(weaker).every(
		([key, value]) =>
			!relativeKeywords.includes(key)
			&& references.identity(schema[key]) === references.identity(value),
	);
}

const openObjectKeywords = new Set(["type", "properties", "required"]);

function isOpenObject(schema: JsonSchema): boolean {
	return (
		schema.type === "object" && Object.keys(schema).every((key) => openObjectKeywords.has(key))
	);
}

const annotations = new Set([
	"title",
	"description",
	"deprecated",
	"default",
	"example",
	"examples",
	"readOnly",
	"writeOnly",
	"externalDocs",
]);

/**
 * Parameters arrive as text, so a string schema without constraints accepts whatever a number or
 * boolean schema beside it reads, and adds nothing to it.
 */
function withoutPlainText(
	schemas: readonly JsonSchema[],
	references: SchemaReferences,
): readonly JsonSchema[] {
	const acceptsAnyText = (schema: JsonSchema): boolean => {
		const { type, anyOf, ...rest } = references.resolve(schema);
		return Array.isArray(anyOf)
			? (anyOf as JsonSchema[]).some(acceptsAnyText)
			: type === "string"
					&& Object.keys(rest).every((key) => annotations.has(key) || key.startsWith("x-"));
	};
	const typed = schemas.filter((schema) => !acceptsAnyText(schema));
	return typed.some((schema) => references.resolve(schema).type !== "string") ? typed : schemas;
}

function propertiesOf(schema: JsonSchema): Record<string, JsonSchema> {
	return (schema.properties ?? {}) as Record<string, JsonSchema>;
}

function requiredOf(schema: JsonSchema): string[] {
	return (schema.required ?? []) as string[];
}

/**
 * What an object schema says about one key: its schema, `false` when a strict object refuses the
 * key, or `undefined` when it accepts any value.
 */
function propertyOf(schema: JsonSchema, name: string): JsonSchema | false | undefined {
	const properties = propertiesOf(schema);
	return Object.hasOwn(properties, name)
		? properties[name]
		: (schema.additionalProperties as JsonSchema | false | undefined);
}

/**
 * What a value is when schemas read it: a JSON value, a JSON value a coercing schema may convert,
 * or the text of a parameter, which a number or boolean schema converts.
 */
type Reading = "json" | "coerced" | "text";

const textTypes = ["string", "number", "integer", "boolean"];

/** The types every schema accepts, or `undefined` when none names a type. */
function typesOf(schemas: readonly JsonSchema[], reading: Reading): Set<string> | undefined {
	let shared: Set<string> | undefined;

	for (const item of schemas) {
		const { type } = item;
		if (type === undefined) continue;
		// Every integer is a number, so an integer schema meets a number schema at integers.
		const own = new Set(
			[type as string | string[]]
				.flat()
				.flatMap((name) =>
					reading === "text" && textTypes.includes(name)
						? textTypes
						: name === "number"
							? ["number", "integer"]
							: [name],
				),
		);
		shared = shared ? new Set([...shared].filter((name) => own.has(name))) : own;
	}

	return shared;
}

/** How many schema combinations a check reads before it assumes a value exists. */
const maxCombinations = 1000;

/**
 * Whether no value satisfies every schema, as far as types, literal values, and the keys objects
 * require prove it. Formats are not compared, and the projection holds no checks such as
 * `.min()`, so `false` can also mean that Routa does not know.
 */
function unsatisfiable(
	schemas: readonly JsonSchema[],
	references: SchemaReferences,
	reading: Reading,
	budget = { left: maxCombinations },
): boolean {
	if (budget.left-- <= 0) return false;

	const parts = schemas
		.filter(
			(schema) =>
				!references.acceptsAnything(schema)
				&& !(reading === "coerced" && references.coerces(schema)),
		)
		.map(references.resolve);
	const composed = parts.findIndex((part) => part.allOf ?? part.anyOf ?? part.oneOf);

	if (composed >= 0) {
		const { allOf, anyOf, oneOf, ...own } = parts[composed]!;
		const others = [...parts.slice(0, composed), ...parts.slice(composed + 1), own];
		const every = [...others, ...((allOf ?? []) as JsonSchema[])];
		const [some = [{}], ...rest] = [anyOf, oneOf].filter(Array.isArray) as JsonSchema[][];
		return some.every((option) =>
			unsatisfiable(
				[...every, option, ...rest.map((oneOf) => ({ oneOf }))],
				references,
				reading,
				budget,
			),
		);
	}

	const types = typesOf(parts, reading);
	if (types?.size === 0) return true;

	const listed = parts.find((part) => "const" in part || Array.isArray(part.enum));

	if (listed) {
		const values = "const" in listed ? [listed.const] : (listed.enum as unknown[]);
		return !values.some((value) => parts.every((part) => accepts(part, value, reading)));
	}

	return [...new Set(parts.flatMap(requiredOf))].some((name) => {
		const values = parts.flatMap((part) => propertyOf(part, name) ?? []);
		return (
			values.includes(false)
			|| (values.length > 1 && unsatisfiable(values as JsonSchema[], references, reading, budget))
		);
	});
}

/** Whether a literal value satisfies the type and literal keywords of a schema. */
function accepts(schema: JsonSchema, value: unknown, reading: Reading): boolean {
	const literals = "const" in schema ? [schema.const] : (schema.enum as unknown[] | undefined);

	if (reading === "text") {
		// A coerced boolean reads any text, and a coerced number reads the text of one, or empty text as zero.
		return literals
			? literals.some((literal) => String(literal) === String(value))
			: !["number", "integer"].includes(schema.type as string) || !Number.isNaN(Number(value));
	}

	const type = value === null ? "null" : Number.isInteger(value) ? "integer" : typeof value;
	return (typesOf([schema], reading)?.has(type) ?? true) && (!literals || literals.includes(value));
}
