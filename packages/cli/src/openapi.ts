import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { allowedSchemes, type AuthenticationMetadata } from "./authentication.js";
import { compareText } from "./compare-text.js";
import {
	type ProjectedOperation,
	type ProjectedResponse,
	type ProjectedResponseCookie,
} from "./contract-schemas.js";
import { operationId, toOpenApiPath } from "./operation-id.js";
import { type MiddlewareMetadata, validateProject } from "./project.js";
import { identityHeaders } from "./request-identity.js";
import * as ts from "./typescript.js";

type OpenApiLike = {
	openapi?: string;
	info?: unknown;
	paths?: Record<
		string,
		Record<
			string,
			{
				operationId?: string;
				security?: unknown;
				parameters?: Array<Record<string, unknown>>;
				requestBody?: Record<string, unknown>;
				responses?: Record<string, unknown>;
			}
		>
	>;
	components?: {
		schemas?: Record<string, unknown>;
		securitySchemes?: Record<string, unknown>;
	};
};

/**
 * Checks the generated OpenAPI document against the saved baseline.
 *
 * @returns An object with an exit code and either standard output on success or standard error on failure.
 */
export function runOpenApiCheck(cwd = process.cwd()): {
	code: number;
	stdout?: string | undefined;
	stderr?: string | undefined;
} {
	const contract = currentContract(cwd);

	if ("failure" in contract) {
		return contract.failure;
	}

	if (!existsSync(join(cwd, BASELINE_FILE))) {
		return missingBaseline;
	}

	const diagnostics = driftDiagnostics(readBaseline(cwd), contract.current);

	if (diagnostics.length > 0) {
		return { code: 1, stderr: `${diagnostics.join("\n")}\n` };
	}

	return { code: 0, stdout: "OpenAPI check passed. No drift detected.\n" };
}

/**
 * Checks for removed OpenAPI operations against the baseline.
 *
 * Writes the generated OpenAPI document back to the baseline file when `--update-baseline` is present.
 *
 * @param argv - Command-line arguments
 * @param cwd - The working directory containing the Routa project
 * @returns An exit result with diagnostics or a success message
 */
export function runOpenApiBreaking(
	argv: readonly string[],
	cwd = process.cwd(),
): { code: number; stdout?: string | undefined; stderr?: string | undefined } {
	const contract = currentContract(cwd);

	if ("failure" in contract) {
		return contract.failure;
	}

	const baseline = join(cwd, BASELINE_FILE);

	// Updating replaces the baseline, so it never parses the old one, even when its JSON is invalid.
	// Without one, it accepts the current contract as the first baseline.
	if (argv.includes("--update-baseline")) {
		const existed = existsSync(baseline);
		mkdirSync(dirname(baseline), { recursive: true });
		writeFileSync(baseline, `${JSON.stringify(contract.current, null, "\t")}\n`);
		return { code: 0, stdout: `OpenAPI baseline ${existed ? "updated" : "created"}.\n` };
	}

	if (!existsSync(baseline)) {
		return missingBaseline;
	}

	const diagnostics = breakingChangeDiagnostics(readBaseline(cwd), contract.current);

	if (diagnostics.length > 0) {
		return {
			code: 1,
			stderr: `${diagnostics.join("\n")}\nRun routa openapi breaking --update-baseline to accept the current contract as the new baseline.\n`,
		};
	}

	return { code: 0, stdout: "OpenAPI breaking check passed. No breaking changes detected.\n" };
}

/**
 * Builds an OpenAPI document for the current project.
 *
 * @param cwd - The project directory to inspect.
 * @returns The generated OpenAPI document, including diagnostics when project validation fails.
 */
export function generateOpenApi(cwd = process.cwd()): OpenApiLike {
	return ts.withSourceFileParsing(cwd, (parser) => generateOpenApiInSession(cwd, parser));
}

/**
 * The document `info` Routa generates. Source carries no title or version
 * yet, so every project gets the same deterministic value.
 */
const defaultInfo = { title: "Routa API", version: "0.0.0" };

function generateOpenApiInSession(cwd: string, parser: ts.SourceFileParser): OpenApiLike {
	const validation = validateProject(cwd, { write: false }, parser);
	const paths: NonNullable<OpenApiLike["paths"]> = {};

	if (validation.diagnostics.length > 0) {
		return {
			openapi: "3.1.0",
			info: defaultInfo,
			paths,
			"x-routa-diagnostics": validation.diagnostics.map((diagnostic) => ({
				code: diagnostic.code,
				message: diagnostic.message,
				file: diagnostic.file,
			})),
		} as OpenApiLike;
	}

	const projection = validation.schemas;

	for (const route of validation.routes) {
		const operations = projection.operations.get(route.file) ?? {};
		const openApiPath = toOpenApiPath(route.path);
		paths[openApiPath] = Object.fromEntries(
			Object.entries(route.responses).map(([method, statuses]) => {
				const operation = operations[method];
				const input = operationInput(route.path, operation?.input);
				const middleware = route.methodMiddleware[method] ?? route.middleware;

				return [
					method,
					{
						operationId: operationId(method, openApiPath),
						...middlewareOpenApiMetadata(middleware, validation.authentication),
						...deprecationMetadata(operation?.deprecation),
						...input,
						responses: operationResponses(
							statuses,
							operation?.responses,
							validation.correlationHeader,
						),
					},
				];
			}),
		);
	}

	const schemas = referencedComponents(paths, projection.components);
	const securitySchemes =
		validation.authentication && securitySchemeObjects(validation.authentication);
	const components = {
		...(Object.keys(schemas).length > 0 ? { schemas } : {}),
		...(securitySchemes ? { securitySchemes } : {}),
	};

	return {
		openapi: "3.1.0",
		info: defaultInfo,
		paths,
		...(Object.keys(components).length > 0 ? { components } : {}),
		...(projection.warnings.length > 0
			? {
					"x-routa-schema-warnings": projection.warnings.map((warning) => ({
						code: warning.code,
						message: `${warning.file}: ${warning.message}`,
					})),
				}
			: {}),
	};
}

/**
 * Keeps the source components a document references, directly or through
 * other components, in key order.
 */
function referencedComponents(
	paths: unknown,
	components: Record<string, unknown>,
): Record<string, unknown> {
	const used = new Set<string>();
	const visit = (value: unknown): void => {
		if (Array.isArray(value)) {
			value.forEach(visit);
			return;
		}

		if (typeof value !== "object" || value === null) {
			return;
		}

		for (const [key, item] of Object.entries(value)) {
			if (key === "$ref" && typeof item === "string" && item.startsWith(componentRefPrefix)) {
				const name = item.slice(componentRefPrefix.length);

				if (!used.has(name) && name in components) {
					used.add(name);
					visit(components[name]);
				}
			} else {
				visit(item);
			}
		}
	};

	visit(paths);
	return Object.fromEntries(
		Object.keys(components)
			.filter((name) => used.has(name))
			.map((name) => [name, components[name]]),
	);
}

const componentRefPrefix = "#/components/schemas/";

/** One Security Scheme Object per configured scheme, keyed by scheme name, in priority order. */
function securitySchemeObjects(authentication: AuthenticationMetadata): Record<string, unknown> {
	return Object.fromEntries(
		authentication.schemes.map((scheme) => [
			scheme.name,
			scheme.kind === "bearer"
				? { type: "http", scheme: "bearer" }
				: scheme.kind === "apiKey"
					? { type: "apiKey", in: "header", name: scheme.header }
					: scheme.kind === "sessionCookie"
						? { type: "apiKey", in: "cookie", name: scheme.cookie }
						: { ...scheme.openapi },
		]),
	);
}

/**
 * The operation's security requirements. Middleware `openapi.security` lists application-owned
 * alternatives. With authentication, every operation also accepts each allowed scheme, as
 * separate alternatives in priority order, and an operation without requireAuth also accepts no
 * credential (`{}`). Routa enforces authentication in addition to application middleware, so
 * each application alternative combines with each authentication alternative.
 */
function operationSecurity(
	middleware: readonly MiddlewareMetadata[],
	authentication: AuthenticationMetadata | undefined,
): Array<Record<string, string[]>> {
	const declared = middleware.flatMap((item) => item.security);

	if (!authentication) {
		return declared;
	}

	const alternatives = [
		...(middleware.some((item) => item.authentication) ? [] : [{}]),
		...allowedSchemes(middleware, authentication).map((name) => ({ [name]: [] })),
	];

	return (declared.length > 0 ? declared : [{}]).flatMap((requirement) =>
		alternatives.map((alternative) => ({ ...requirement, ...alternative })),
	);
}

function middlewareOpenApiMetadata(
	middleware: readonly MiddlewareMetadata[],
	authentication: AuthenticationMetadata | undefined,
): Record<string, unknown> {
	const security = operationSecurity(middleware, authentication);
	const permissions = Array.from(new Set(middleware.flatMap((item) => item.permissions))).sort();
	return {
		...(security.length > 0 ? { security } : {}),
		...(permissions.length > 0 ? { "x-routa-authz": permissions } : {}),
	};
}

function deprecationMetadata(
	deprecation: ProjectedOperation["deprecation"],
): Record<string, unknown> {
	if (!deprecation) return {};
	return {
		deprecated: true,
		...(deprecation.sunset ? { "x-routa-sunset": deprecation.sunset } : {}),
		...(deprecation.replacement ? { "x-routa-replacement": deprecation.replacement } : {}),
	};
}

/**
 * Builds OpenAPI responses for a route operation from its source statuses.
 *
 * @param statuses - The response statuses discovered from route code.
 * @param projected - One composed response per status, from route outcomes and middleware rejects.
 * @param correlationHeader - The header Routa echoes correlation in, when correlation is on.
 * @returns OpenAPI response entries for the operation.
 */
function operationResponses(
	statuses: number[],
	projected: Map<number, ProjectedResponse> | undefined,
	correlationHeader: string | undefined,
): Record<string, unknown> {
	return Object.fromEntries(
		statuses.map((status) => {
			const response = projected?.get(status);
			return [
				String(status),
				{
					description: response?.description ?? "Generated by Routa",
					headers: {
						...(response?.headers ? headerObjects(response.headers) : {}),
						...(response?.cookies
							? setCookieHeader(response.cookies, response.setCookieRequired ?? false)
							: {}),
						...identityHeaders(correlationHeader),
					},
					...(response?.schema
						? { content: { "application/json": { schema: response.schema } } }
						: {}),
				},
			];
		}),
	);
}

/**
 * Builds OpenAPI Header Objects for an outcome's declared response headers.
 *
 * The schema keeps its metadata. The description is also lifted to the Header Object, where
 * OpenAPI tooling reads it.
 */
function headerObjects(
	headers: NonNullable<ProjectedResponse["headers"]>,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(headers).map(([name, header]) => [
			name,
			{
				...(header.required ? { required: true } : {}),
				...(header.description ? { description: header.description } : {}),
				schema: header.schema,
			},
		]),
	);
}

/**
 * Builds the one standard `Set-Cookie` Header Object for a response's declared cookies.
 *
 * The description lists each cookie's name and static attributes and says every cookie is its
 * own repeated field. It never carries a value, an example, or a vendor extension. It names as
 * always set or cleared only the cookies every outcome under the status requires. The header is
 * required when every outcome requires some cookie, even when they require different ones.
 */
function setCookieHeader(
	cookies: readonly ProjectedResponseCookie[],
	required: boolean,
): Record<string, unknown> {
	const described = cookies.map((cookie) => {
		const attributes = [
			...(cookie.httpOnly ? ["HttpOnly"] : []),
			...(cookie.secure ? ["Secure"] : []),
			`SameSite=${cookie.sameSite[0]!.toUpperCase()}${cookie.sameSite.slice(1)}`,
			...(cookie.domain ? [`Domain=${cookie.domain}`] : []),
			`Path=${cookie.path}`,
			...(cookie.expires ? [`Expires=${cookie.expires}`] : []),
			...(cookie.maxAge === undefined ? [] : [`Max-Age=${cookie.maxAge}`]),
			...(cookie.partitioned ? ["Partitioned"] : []),
		];
		return `"${cookie.name}" (${attributes.join(", ")})`;
	});

	const always = cookies.filter((cookie) => cookie.required).map((cookie) => `"${cookie.name}"`);

	return {
		"Set-Cookie": {
			description: `Routa sends each declared cookie as its own repeated Set-Cookie field, never as one comma-joined value. This response may set or clear: ${described.join("; ")}.${always.length ? ` It always sets or clears: ${always.join("; ")}.` : ""}`,
			...(required ? { required: true } : {}),
			schema: { type: "string" },
		},
	};
}

/**
 * Formats Routa graph diagnostics from an OpenAPI document.
 *
 * @returns The diagnostics as formatted strings.
 */
function invalidGraphDiagnostics(document: OpenApiLike): string[] {
	const diagnostics = (
		document as { "x-routa-diagnostics"?: Array<{ code: string; message: string; file?: string }> }
	)["x-routa-diagnostics"];

	return (diagnostics ?? []).map((diagnostic) => {
		const location = diagnostic.file ? `${diagnostic.file}: ` : "";
		return `${diagnostic.code}: ${location}${diagnostic.message}`;
	});
}

/**
 * Builds OpenAPI input for a route.
 *
 * @param path - The route path containing `:param` segments.
 * @param input - The parsed contract input for the route.
 * @returns An object containing OpenAPI `parameters` and, when present, a JSON `requestBody`.
 */
function operationInput(path: string, input: ProjectedOperation["input"] | undefined) {
	const parameters = [
		...pathParams(path).map((name) => ({
			name,
			in: "path",
			required: true,
			schema: input?.params ? propertySchema(input.params, name) : { type: "string" },
		})),
		...parameterSchemas(input?.query, "query"),
		...parameterSchemas(input?.headers, "header"),
		...parameterSchemas(input?.cookies, "cookie"),
	];

	return {
		...(parameters.length > 0 ? { parameters } : {}),
		...(input?.body
			? {
					requestBody: {
						required: true,
						content: {
							"application/json": {
								schema: input.body,
							},
						},
					},
				}
			: {}),
	};
}

/**
 * Builds OpenAPI parameter definitions from an object schema.
 *
 * @param schema - The schema whose properties become parameters.
 * @param location - The OpenAPI parameter location.
 * @returns The parameter definitions for each property in `schema`.
 */
function parameterSchemas(schema: unknown, location: string): Array<Record<string, unknown>> {
	if (!isObjectSchema(schema)) {
		return [];
	}

	return Object.entries(schema.properties ?? {}).map(([name, value]) => ({
		name,
		in: location,
		required: Array.isArray(schema.required) ? schema.required.includes(name) : false,
		schema: value,
	}));
}

/**
 * Gets the schema for a named object property.
 *
 * @param schema - The object schema to read from
 * @param name - The property name
 * @returns The property's schema, or `{ type: "string" }` when no schema is defined
 */
function propertySchema(schema: unknown, name: string): unknown {
	if (!isObjectSchema(schema)) {
		return { type: "string" };
	}

	return schema.properties?.[name] ?? { type: "string" };
}

/**
 * Determines whether a value is an object schema.
 *
 * @param value - The value to check.
 * @returns `true` if the value is a non-null object, `false` otherwise.
 */
function isObjectSchema(value: unknown): value is {
	type?: string;
	properties?: Record<string, unknown>;
	required?: string[];
} {
	return typeof value === "object" && value !== null;
}

/**
 * Extracts parameter names from a route path.
 *
 * @returns The parameter names found in `:name` segments.
 */
function pathParams(path: string): string[] {
	return Array.from(path.matchAll(/:([^/]+)/g), ([, name]) => name!);
}

/**
 * Compares two OpenAPI documents and reports drift between them.
 *
 * @returns Diagnostic strings for removed operations, removed response statuses, schema changes, security changes, and added response statuses.
 */
function driftDiagnostics(baseline: OpenApiLike, current: OpenApiLike): string[] {
	const diagnostics: string[] = [];

	for (const [path, methods] of Object.entries(baseline.paths ?? {})) {
		for (const [method, operation] of Object.entries(methods)) {
			const currentOperation = current.paths?.[path]?.[method];

			if (!currentOperation) {
				diagnostics.push(`OPENAPI_DRIFT: ${method.toUpperCase()} ${path} removed`);
				continue;
			}

			for (const status of Object.keys(operation.responses ?? {})) {
				if (!(status in (currentOperation.responses ?? {}))) {
					diagnostics.push(
						`OPENAPI_DRIFT: ${method.toUpperCase()} ${path} response ${status} removed`,
					);
				}
			}

			const changes = operationChanges(
				comparableOperation(operation, baseline.components?.schemas),
				comparableOperation(currentOperation, current.components?.schemas),
			);

			if (changes.length > 0) {
				diagnostics.push(
					`OPENAPI_DRIFT: ${method.toUpperCase()} ${path} schema changed: ${changes.join("; ")}`,
				);
			}

			if (
				comparableSecurity(operation.security) !== comparableSecurity(currentOperation.security)
			) {
				diagnostics.push(`OPENAPI_DRIFT: ${method.toUpperCase()} ${path} security changed`);
			}
		}
	}

	for (const [path, methods] of Object.entries(current.paths ?? {})) {
		for (const [method, operation] of Object.entries(methods)) {
			const baselineOperation = baseline.paths?.[path]?.[method];

			if (!baselineOperation) {
				diagnostics.push(`OPENAPI_DRIFT: ${method.toUpperCase()} ${path} added`);
				continue;
			}

			const baselineResponses = baselineOperation.responses ?? {};
			const currentStatuses = Object.keys(operation.responses ?? {});

			for (const status of currentStatuses) {
				if (!(status in baselineResponses)) {
					diagnostics.push(
						`OPENAPI_DRIFT: ${method.toUpperCase()} ${path} response ${status} added`,
					);
				}
			}
		}
	}

	return diagnostics;
}

/**
 * Names the parts of an operation that differ: its parameters, its request body, and each
 * response's headers, by name, and the rest of the response. A status only one side has is left
 * to the added and removed lines.
 */
function operationChanges(
	baseline: ReturnType<typeof comparableOperation>,
	current: ReturnType<typeof comparableOperation>,
): string[] {
	const changes: string[] = [];

	if (stableJson(baseline.parameters) !== stableJson(current.parameters)) {
		changes.push("parameters");
	}

	if (stableJson(baseline.requestBody) !== stableJson(current.requestBody)) {
		changes.push("request body");
	}

	const baselineResponses = (baseline.responses ?? {}) as Record<string, Record<string, unknown>>;
	const currentResponses = (current.responses ?? {}) as Record<string, Record<string, unknown>>;

	for (const status of Object.keys(currentResponses).sort(compareText)) {
		const before = baselineResponses[status];
		const after = currentResponses[status];

		if (!before || !after) {
			continue;
		}

		const { headers: beforeHeaders = {}, ...beforeRest } = before as {
			headers?: Record<string, unknown>;
		};
		const { headers: afterHeaders = {}, ...afterRest } = after as {
			headers?: Record<string, unknown>;
		};
		const headerChanges = [
			...new Set([...Object.keys(beforeHeaders), ...Object.keys(afterHeaders)]),
		]
			.sort(compareText)
			.flatMap((name) =>
				!(name in beforeHeaders)
					? [`${name} added`]
					: !(name in afterHeaders)
						? [`${name} removed`]
						: stableJson(beforeHeaders[name]) !== stableJson(afterHeaders[name])
							? [`${name} changed`]
							: [],
			);

		if (headerChanges.length > 0) {
			changes.push(`response ${status} headers (${headerChanges.join(", ")})`);
		}

		if (stableJson(beforeRest) !== stableJson(afterRest)) {
			changes.push(`response ${status} body`);
		}
	}

	return changes;
}

/**
 * Serializes an operation's security requirements for comparison. Absent and
 * empty security compare equal, and requirement and scope order do not matter.
 */
function comparableSecurity(security: unknown): string {
	if (!Array.isArray(security)) {
		return "[]";
	}

	return JSON.stringify(
		security
			.map((requirement) =>
				JSON.stringify(
					Object.entries(requirement ?? {})
						.sort(([left], [right]) => compareText(left, right))
						.map(([name, scopes]) => [name, Array.isArray(scopes) ? [...scopes].sort() : scopes]),
				),
			)
			.sort(),
	);
}

/**
 * Normalizes an operation for stable comparison.
 *
 * Component references are inlined first, so a schema compares by content
 * whether a document spells it inline or as a `$ref`.
 *
 * @returns A normalized object containing the operation's parameters, request body, and responses.
 */
function comparableOperation(
	operation: {
		parameters?: Array<Record<string, unknown>>;
		requestBody?: Record<string, unknown>;
		responses?: Record<string, unknown>;
	},
	components: Record<string, unknown> = {},
) {
	const inline = (value: unknown) => inlineComponentRefs(value, components, new Set());
	return {
		parameters: normalize(
			(operation.parameters ?? []).map((parameter) =>
				comparableParameter(inline(parameter) as Record<string, unknown>),
			),
		),
		requestBody: normalizeRequestBody(
			inline(operation.requestBody) as Record<string, unknown> | undefined,
		),
		responses: normalize(keepSetCookieContract(inline(operation.responses ?? {}))),
	};
}

/**
 * Keeps the `Set-Cookie` Header Object's description in the comparison.
 *
 * Descriptions are prose and do not count as drift, but Routa writes the cookie names and
 * attributes only into this one description, so it carries contract facts. It moves to a key
 * `normalize` keeps.
 */
function keepSetCookieContract(responses: unknown): unknown {
	if (typeof responses !== "object" || responses === null) {
		return responses;
	}

	return Object.fromEntries(
		Object.entries(responses).map(([status, response]) => {
			const headers = (response as { headers?: unknown } | null)?.headers;

			if (typeof headers !== "object" || headers === null) {
				return [status, response];
			}

			return [
				status,
				{
					...(response as object),
					headers: Object.fromEntries(
						Object.entries(headers).map(([name, header]) => {
							const { description, ...rest } = (header ?? {}) as Record<string, unknown>;

							return name.toLowerCase() === "set-cookie" && typeof description === "string"
								? [name, { ...rest, setCookieContract: description }]
								: [name, header];
						}),
					),
				},
			];
		}),
	);
}

/**
 * Replaces `#/components/schemas/*` references with the referenced schema.
 * Sibling keywords next to a `$ref` apply on top of the referenced schema.
 */
function inlineComponentRefs(
	value: unknown,
	components: Record<string, unknown>,
	seen: Set<string>,
): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => inlineComponentRefs(item, components, seen));
	}

	if (typeof value !== "object" || value === null) {
		return value;
	}

	const { $ref, ...rest } = value as Record<string, unknown>;
	const siblings = Object.fromEntries(
		Object.entries(rest).map(([key, item]) => [key, inlineComponentRefs(item, components, seen)]),
	);

	if (typeof $ref !== "string" || !$ref.startsWith(componentRefPrefix)) {
		return $ref === undefined ? siblings : { $ref, ...siblings };
	}

	const name = $ref.slice(componentRefPrefix.length);
	const target = components[name];

	if (typeof target !== "object" || target === null || seen.has(name)) {
		return { $ref, ...siblings };
	}

	return {
		...(inlineComponentRefs(target, components, new Set([...seen, name])) as Record<
			string,
			unknown
		>),
		...siblings,
	};
}

/**
 * Normalizes a parameter for comparison.
 *
 * Header names are case-insensitive in HTTP and generated source uses lowercase
 * names, so header parameters compare by lowercase name.
 */
function comparableParameter(parameter: Record<string, unknown>): Record<string, unknown> {
	if (parameter.in === "header" && typeof parameter.name === "string") {
		return { ...parameter, name: parameter.name.toLowerCase() };
	}

	return parameter;
}

/**
 * Normalizes a request body for comparison.
 *
 * @param requestBody - The request body to normalize.
 * @returns The normalized request body without the `required` field.
 */
function normalizeRequestBody(requestBody: Record<string, unknown> | undefined): unknown {
	if (!requestBody) {
		return normalize(requestBody);
	}

	const { required: _required, ...rest } = requestBody;
	return normalize(rest);
}

/**
 * Normalizes a value for stable JSON comparison.
 */
function normalize(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value
			.map(normalize)
			.sort((left, right) => compareText(stableJson(left), stableJson(right)));
	}

	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(
			Object.entries(canonicalizeSchema(value as Record<string, unknown>))
				.filter(([, item]) => !isEmptySchemaContainer(item))
				.filter(([key]) => key !== "description")
				.sort(([left], [right]) => compareText(left, right))
				.map(([key, item]) => [key, normalize(item)]),
		);
	}

	return value;
}

/**
 * Canonicalizes schema spellings that have several equivalent OpenAPI forms.
 *
 * `const` without a `type` gains the inferred type, and 3.1 nullable type
 * arrays become an `anyOf` with `{ type: "null" }` so that source-derived
 * schemas compare equal to hand-written baselines.
 *
 * @param value - The object entry to canonicalize
 * @returns The canonical object form used for comparison
 */
function canonicalizeSchema(value: Record<string, unknown>): Record<string, unknown> {
	let result = value;

	if (
		"const" in result
		&& !("type" in result)
		&& ["string", "number", "boolean"].includes(typeof result.const)
	) {
		result = { ...result, type: typeof result.const };
	}

	if (Array.isArray(result.type) && result.type.includes("null")) {
		const rest = result.type.filter((entry) => entry !== "null");
		const { type: _type, ...others } = result;
		return {
			anyOf: [{ ...others, type: rest.length === 1 ? rest[0] : rest }, { type: "null" }],
		};
	}

	return result;
}

/**
 * Serializes a normalized value to JSON.
 *
 * @param value - The value to serialize
 * @returns The JSON string for the normalized value
 */
function stableJson(value: unknown): string {
	return JSON.stringify(normalize(value));
}

/**
 * Determines whether a value is an empty schema container.
 *
 * @param value - The value to inspect.
 * @returns `true` if `value` is an empty array or an object with no own keys, `false` otherwise.
 */
function isEmptySchemaContainer(value: unknown): boolean {
	return (
		(Array.isArray(value) && value.length === 0)
		|| (typeof value === "object"
			&& value !== null
			&& !Array.isArray(value)
			&& Object.keys(value).length === 0)
	);
}

/**
 * Reports compatibility changes between the baseline and the current OpenAPI document.
 *
 * @returns Diagnostic strings for every detected breaking change.
 */
function breakingChangeDiagnostics(baseline: OpenApiLike, current: OpenApiLike): string[] {
	const diagnostics: string[] = [];

	for (const [path, methods] of Object.entries(baseline.paths ?? {})) {
		for (const [method, baselineOperation] of Object.entries(methods)) {
			const currentOperation = current.paths?.[path]?.[method];

			if (!currentOperation) {
				diagnostics.push(`OPENAPI_REMOVED_OPERATION: ${method.toUpperCase()} ${path}`);
				continue;
			}

			diagnostics.push(
				...requiredInputDiagnostics(path, method, baselineOperation, currentOperation),
			);
		}
	}

	return diagnostics;
}

/**
 * Reports inputs that became mandatory, because callers which omit them would
 * no longer be compatible with the current operation.
 */
function requiredInputDiagnostics(
	path: string,
	method: string,
	baseline: NonNullable<OpenApiLike["paths"]>[string][string],
	current: NonNullable<OpenApiLike["paths"]>[string][string],
): string[] {
	const diagnostics: string[] = [];
	const previous = new Map(
		(baseline.parameters ?? []).flatMap((parameter) => {
			const key = parameterKey(parameter);
			return key ? [[key, parameter] as const] : [];
		}),
	);

	for (const parameter of current.parameters ?? []) {
		const key = parameterKey(parameter);

		if (!key || parameter.required !== true) {
			continue;
		}

		const before = previous.get(key);
		if (before?.required !== true) {
			const name = typeof parameter.name === "string" ? parameter.name : "unknown";
			const location = typeof parameter.in === "string" ? parameter.in : "parameter";
			diagnostics.push(
				`OPENAPI_REQUIRED_INPUT: ${method.toUpperCase()} ${path} ${location} parameter "${name}" became required`,
			);
		}
	}

	if (current.requestBody?.required === true && baseline.requestBody?.required !== true) {
		diagnostics.push(
			`OPENAPI_REQUIRED_INPUT: ${method.toUpperCase()} ${path} request body became required`,
		);
	}

	if (tighterSecurity(baseline.security, current.security)) {
		diagnostics.push(
			`OPENAPI_TIGHTER_AUTH: ${method.toUpperCase()} ${path} now requires authentication`,
		);
	}

	return diagnostics;
}

/**
 * Whether security now refuses credentials it accepted: some baseline requirement no longer meets
 * any current one, because each current requirement needs a scheme or scope it lacks.
 */
function tighterSecurity(baseline: unknown, current: unknown): boolean {
	const required = securityRequirements(current);

	return securityRequirements(baseline).some(
		(held) =>
			!required.some((requirement) =>
				Object.entries(requirement).every(([scheme, scopes]) => {
					const granted = held[scheme];
					return (
						Array.isArray(granted)
						&& (!Array.isArray(scopes) || scopes.every((scope) => granted.includes(scope)))
					);
				}),
			),
	);
}

/** An operation's security alternatives. None, like `{}`, accepts a request without credentials. */
function securityRequirements(security: unknown): Array<Record<string, unknown>> {
	const requirements = Array.isArray(security)
		? security.filter(
				(item): item is Record<string, unknown> => typeof item === "object" && item !== null,
			)
		: [];
	return requirements.length > 0 ? requirements : [{}];
}

function parameterKey(parameter: Record<string, unknown>): string | undefined {
	if (typeof parameter.name !== "string" || typeof parameter.in !== "string") {
		return undefined;
	}

	const name = parameter.in === "header" ? parameter.name.toLowerCase() : parameter.name;
	return `${parameter.in}:${name}`;
}

const BASELINE_FILE = ".routa/openapi-baseline.json";

/**
 * Generates the current contract for `openapi check` and `openapi breaking`, without parsing the
 * baseline.
 *
 * @param cwd - The working directory containing the Routa project
 * @returns The generated document, or the failure to return when the baseline file is missing or
 *   the route graph is invalid
 */
function currentContract(
	cwd: string,
): { current: OpenApiLike } | { failure: { code: number; stderr: string } } {
	const current = generateOpenApi(cwd);
	const invalidGraph = invalidGraphDiagnostics(current);

	return invalidGraph.length > 0
		? { failure: { code: 1, stderr: `${invalidGraph.join("\n")}\n` } }
		: { current };
}

const missingBaseline = {
	code: 1,
	stderr: `Missing ${BASELINE_FILE}. Run routa openapi breaking --update-baseline to accept the current contract as the first baseline.\n`,
};

/**
 * Loads the OpenAPI baseline from the project. Call it once the file is known to exist.
 *
 * @param cwd - The directory containing the `.routa/openapi-baseline.json` file.
 * @returns The parsed baseline document
 * @throws When the file is not valid JSON
 */
function readBaseline(cwd: string): OpenApiLike {
	try {
		return JSON.parse(readFileSync(join(cwd, BASELINE_FILE), "utf8")) as OpenApiLike;
	} catch (error) {
		const details = error instanceof Error ? error.message : String(error);
		throw new Error(
			`ROUTA_OPENAPI_BASELINE_INVALID_JSON: Could not parse .routa/openapi-baseline.json: ${details}\n`
				+ "Fix the JSON syntax, or recreate the baseline with: routa openapi breaking --update-baseline",
			{ cause: error },
		);
	}
}
