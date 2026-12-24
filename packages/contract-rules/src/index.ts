/**
 * Rules core and the CLI both enforce, written once. Core and the CLI bundle this package, so no
 * published package depends on it.
 */
export {
	correlationHeaderProblem,
	type CorrelationHeaderProblem,
	correlationValueSchema,
	defaultCorrelationHeader,
	type HeaderCredentialScheme,
	isCorrelationValue,
	isHeaderName,
	requestIdHeader,
	reservedResponseHeaders,
} from "./headers.js";
export {
	type AuthenticationOutcomeName,
	authenticationOutcomes,
	challengeSchemes,
	isRealm,
	isSchemeName,
	type OperationAuthentication,
	operationAuthenticationOutcomes,
} from "./authentication.js";
export { reservedAuthContext, reservedContext, type ReservedContextKey } from "./context.js";
export { requestErrorCodes, requestErrorStages } from "./request-errors.js";

/** Public problem fields shared by the runtime and static response projection. */
export const authorizationProblem = Object.freeze({
	type: "https://routa-ts.dev/problems/authorization-denied",
	title: "Forbidden",
	status: 403,
	code: "authorizationDenied",
} as const);
