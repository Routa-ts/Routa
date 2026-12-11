import { type RuntimeAuthentication, runtimeAuthentication } from "./authentication.js";
import type { CreateHonoAppOptions } from "./hono.js";
import { createLogger, type RoutaLogger } from "./logger.js";
import { assertCreatedLogger } from "./logger-registry.js";
import { type ReportRequestError, requestErrorReporterOf } from "./request-errors.js";
import { assertCorrelationReadsNoCredential, correlationHeaderOf } from "./request-identity.js";

/**
 * An application's options, read once and checked before the services factory runs. Every later
 * layer receives this value unchanged, so a later change to the options object, by the factory or
 * anything else, cannot replace what requests use.
 */
export type SettledOptions = {
	/** The logger requests and the services factory log through; a disabled one when none is set. */
	readonly logger: RoutaLogger;
	/** The lowercase correlation header, or `undefined` when correlation is off. */
	readonly correlationHeader: string | undefined;
	/** The application's `onRequestError`, contained so it cannot affect the request. */
	readonly report: ReportRequestError | undefined;
	readonly authentication: RuntimeAuthentication | undefined;
	readonly lifecycleHeaders: boolean | undefined;
	readonly validateResponses: boolean;
};

/** The options {@link settleOptions} reads, each of which may be given as `undefined`. */
type ApplicationOptions = {
	readonly [K in keyof CreateHonoAppOptions]?: CreateHonoAppOptions[K] | undefined;
};

/**
 * Reads and checks an application's options once.
 *
 * @param logging - Who supplied the logger and how to turn logging off, for the logger message
 * @throws {TypeError} When the logger, correlation, `onRequestError`, or authentication is
 *   invalid, or the correlation header is one a credential scheme reads
 */
export function settleOptions(
	options: ApplicationOptions,
	logging: { readonly where: string; readonly turnOff: string },
): SettledOptions {
	const { logger } = options;
	if (logger !== undefined) {
		assertCreatedLogger(logger, logging.where, logging.turnOff);
	}
	const correlationHeader = correlationHeaderOf(options.correlation);
	const authentication =
		options.authentication === undefined
			? undefined
			: runtimeAuthentication(options.authentication);
	assertCorrelationReadsNoCredential(correlationHeader, authentication);
	const policy = options.responseValidation ?? "development";

	return Object.freeze({
		logger: logger ?? createLogger({ enabled: false }),
		correlationHeader,
		report: requestErrorReporterOf(options.onRequestError),
		authentication,
		lifecycleHeaders: options.lifecycleHeaders,
		validateResponses: policy === "always" || (options.runtimeMode ?? "dev") === "dev",
	});
}
