import { coreCall, objectLiteral, propertyName, unwrapExpression } from "./ast.js";
import * as ts from "./typescript.js";

/** The HTTP methods a route file may declare. Routa generates OPTIONS itself. */
export const httpMethods: ReadonlySet<string> = new Set([
	"get",
	"post",
	"put",
	"patch",
	"delete",
	"head",
]);

/** A route file as Routa reads it from source, without running it. */
export type RouteFile = {
	/** The object passed to the `createRouteRoot(path)` route: route-file middleware and services. */
	readonly root: ts.ObjectLiteralExpression;
	/** Each method's route contract, the object passed to core's `createRoute`, by lowercase method. */
	readonly contracts: ReadonlyMap<string, ts.ObjectLiteralExpression>;
	/** Lowercase methods whose value is not a `createRoute({ ... })` call Routa can read. */
	readonly unresolvedMethods: readonly string[];
	/** Whether the root declares an `options` key, which Routa generates instead. */
	readonly explicitOptions: boolean;
};

const routeFiles = new WeakMap<ts.SourceFile, RouteFile | null>();

/**
 * Reads a route file's default export: a `createRouteRoot(path)({ ... })` call, directly or
 * through a local `const`, and each HTTP method key whose value calls `@routa-ts/core`'s
 * `createRoute` with an object literal, imported by any name or through a namespace. A repeated
 * key replaces the earlier one, as it does when the module runs.
 *
 * @returns `undefined` when the file exports no route root Routa can read
 */
export function readRouteFile(sourceFile: ts.SourceFile): RouteFile | undefined {
	const cached = routeFiles.get(sourceFile);

	if (cached !== undefined) {
		return cached ?? undefined;
	}

	const root = rootObject(sourceFile);
	const routeFile = root && methodContracts(root);
	routeFiles.set(sourceFile, routeFile ?? null);
	return routeFile;
}

function methodContracts(root: ts.ObjectLiteralExpression): RouteFile {
	const contracts = new Map<string, ts.ObjectLiteralExpression>();
	const unresolved = new Set<string>();
	let explicitOptions = false;

	for (const property of root.properties) {
		const key = ts.isSpreadAssignment(property) ? undefined : propertyName(property.name);

		if (key === "options") {
			explicitOptions = true;
		}

		if (!key || !httpMethods.has(key)) {
			continue;
		}

		const call = ts.isPropertyAssignment(property)
			? coreCall(property.initializer, "createRoute")
			: undefined;
		const contract = call && objectLiteral(call.arguments[0]);

		if (contract) {
			contracts.set(key, contract);
			unresolved.delete(key);
		} else {
			contracts.delete(key);
			unresolved.add(key);
		}
	}

	return { root, contracts, unresolvedMethods: [...unresolved], explicitOptions };
}

function rootObject(sourceFile: ts.SourceFile): ts.ObjectLiteralExpression | undefined {
	for (const statement of sourceFile.statements) {
		if (!ts.isExportAssignment(statement) || statement.isExportEquals) {
			continue;
		}

		const route = local(sourceFile, statement.expression);

		if (!ts.isCallExpression(route)) {
			return;
		}

		// `createRouteRoot("/path")({ ... })`, or a local `const route = createRouteRoot("/path")`.
		const rootCall = local(sourceFile, route.expression);

		return coreCall(rootCall, "createRouteRoot") ? objectLiteral(route.arguments[0]) : undefined;
	}
}

/** An identifier's local variable initializer, or the expression itself, unwrapped. */
function local(sourceFile: ts.SourceFile, expression: ts.Expression): ts.Expression {
	const unwrapped = unwrapExpression(expression);

	if (!ts.isIdentifier(unwrapped)) {
		return unwrapped;
	}

	for (const statement of sourceFile.statements) {
		if (!ts.isVariableStatement(statement)) {
			continue;
		}

		for (const declaration of statement.declarationList.declarations) {
			if (
				ts.isIdentifier(declaration.name)
				&& declaration.name.text === unwrapped.text
				&& declaration.initializer
			) {
				return unwrapExpression(declaration.initializer);
			}
		}
	}

	return unwrapped;
}
