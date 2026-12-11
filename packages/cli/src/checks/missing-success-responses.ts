import type { Diagnostic, ProjectModel } from "../project.js";

/** Redirects that end a request successfully, such as a short link's 302. */
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

/**
 * Reports route methods that declare neither a 2xx success response nor a redirect.
 *
 * DELETE methods are included and may satisfy the check with a 204 response.
 *
 * @param routes - Route metadata to inspect
 * @returns Diagnostics for route methods missing a declared 2xx response
 */
export function missingSuccessResponseDiagnostics({ routes }: ProjectModel): Diagnostic[] {
	const diagnostics: Diagnostic[] = [];

	for (const route of routes) {
		for (const [method, statuses] of Object.entries(route.responses)) {
			if (
				!statuses.some((status) => (status >= 200 && status < 300) || redirectStatuses.has(status))
			) {
				diagnostics.push({
					code: "ROUTA_MISSING_SUCCESS_RESPONSE",
					severity: "error",
					message: `${method.toUpperCase()} ${route.path} is missing a 2xx success or redirect response.`,
					file: route.file,
					routePath: route.path,
					suggestion:
						method === "delete"
							? "Add a declared success response with a 2xx HTTP status (204 is allowed)."
							: "Add a declared success response with a 2xx HTTP status, or a redirect with 301, 302, 303, 307, or 308.",
				});
			}
		}
	}

	return diagnostics;
}
