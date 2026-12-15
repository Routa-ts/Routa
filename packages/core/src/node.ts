import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { initializeApplication, environmentFailures } from "./hono-runtime.js";
import { requestLifetimes } from "./request-lifecycle.js";
import { problem } from "./request-execution.js";
import { RequestCancellationError, type RoutaConfig } from "./index.js";
import type { RoutaLogger } from "./logger.js";
import { requestIdHeader } from "@routa-ts/contract-rules";
import { assertCreatedLogger } from "./logger-registry.js";
import { loadProject, projectLogger } from "./project.js";
import { createCleanupScope } from "./services.js";
import type { ProjectModules } from "./testing.js";

type Definition = { readonly config: RoutaConfig; readonly modules: ProjectModules };
type State = "starting" | "running" | "stopping" | "stopped";
type Phase =
	| "configuration"
	| "initialization"
	| "listener"
	| "requestCleanup"
	| "applicationCleanup";
type Failure = Readonly<{ code: string; phase: Phase }>;
type Pending = {
	initialization: number;
	requestExecution: number;
	transmissions: number;
	requestCleanup: number;
	applicationCleanup: number;
};
type Report<T extends "completed" | "deadlineExceeded" = "completed" | "deadlineExceeded"> =
	Readonly<{
		outcome: T;
		elapsedMs: number;
		pending: Readonly<Pending>;
		primaryFailure: Failure | undefined;
		failures: readonly Failure[];
		failureCount: number;
	}>;

function budget(config: RoutaConfig) {
	const options = config.lifecycle;
	if (options === undefined) return 30000;
	if (options === null || typeof options !== "object" || Array.isArray(options)) return undefined;
	const value = options.shutdownTimeoutMs;
	if (value === undefined) return 30000;
	return Number.isInteger(value) && value >= 0 && value <= 2147483647 ? value : undefined;
}

/** Starts one instance. Only the executable decides when to exit. */
export function startServer(app: Definition) {
	let state: State = "starting";
	const started = Promise.withResolvers<AddressInfo>();
	const closed = Promise.withResolvers<Report<"completed">>();
	const bounded = Promise.withResolvers<Report>();
	const scope = createCleanupScope(() =>
		record({ code: "cleanupFailed", phase: "applicationCleanup" }),
	);
	const active = new Set<AbortController>();
	const drained = Promise.withResolvers<void>();
	const transmitted = Promise.withResolvers<void>();
	const pending: Pending = {
		initialization: 1,
		requestExecution: 0,
		transmissions: 0,
		requestCleanup: 0,
		applicationCleanup: 0,
	};
	let logger: RoutaLogger | undefined;
	let server: Server | undefined;
	let timeout = 30000;
	let began = 0;
	let primaryFailure: Failure | undefined;
	const failures: Failure[] = [];
	let failureCount = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	// An owner may await closed without separately observing a startup rejection.
	void started.promise.catch(() => {});
	function log(
		level: "info" | "error",
		event: string,
		message: string,
		data?: Record<string, unknown>,
	) {
		try {
			logger?.[level](event, message, data);
		} catch {
			// A damaged logger must not prevent cancellation or settlement.
		}
	}
	function record(failure: Failure) {
		failureCount++;
		if (failures.length < 10) failures.push(Object.freeze(failure));
		log("error", "api.failed", "Routa lifecycle failure.", { ...failure });
	}
	function snapshot<T extends Report["outcome"]>(outcome: T): Report<T> {
		return Object.freeze({
			outcome,
			elapsedMs: Math.round(performance.now() - began),
			pending: Object.freeze({ ...pending }),
			primaryFailure,
			failures: Object.freeze([...failures]),
			failureCount,
		});
	}
	function expire() {
		bounded.resolve(snapshot("deadlineExceeded"));
		server?.closeAllConnections();
		for (const controller of active) controller.abort(new RequestCancellationError());
		log("error", "api.deadline_exceeded", "Shutdown deadline exceeded.");
	}
	async function finish() {
		// Node may classify a response as idle after end() but before its bytes
		// finish writing. Close admission first, then let close() reap idle sockets.
		if (pending.transmissions) await transmitted.promise;
		const disconnected = new Promise<void>((resolve) => {
			if (server) server.close(() => resolve());
			else resolve();
		});
		await Promise.all([initialization.promise, disconnected]);
		if (active.size) await drained.promise;
		pending.applicationCleanup = 1;
		await scope.release().catch(() => {
			/* Each failure was recorded as it occurred. */
		});
		pending.applicationCleanup = 0;
		clearTimeout(timer);
		state = "stopped";
		const report = snapshot("completed");
		bounded.resolve(report);
		closed.resolve(report);
		log("info", "api.stopped", "Routa API stopped.");
	}
	function shutdown() {
		if (state === "starting" || state === "running") {
			state = "stopping";
			began = performance.now();
			started.reject(
				primaryFailure ?? Object.freeze({ code: "startupInterrupted", phase: "initialization" }),
			);
			if (timeout === 0) expire();
			else timer = setTimeout(expire, timeout);
			void finish();
		}
		return bounded.promise;
	}
	function fail(code: string, phase: Phase) {
		if (primaryFailure || state === "stopped") return;
		primaryFailure = Object.freeze({ code, phase });
		record(primaryFailure);
		void shutdown();
	}
	function checkpoint() {
		if (state !== "starting") throw interrupted;
	}
	const interrupted = Symbol();
	async function initialize() {
		let phase: Phase = "configuration";
		try {
			const configured = projectLogger(app.config);
			if (configured !== undefined)
				assertCreatedLogger(
					configured,
					"src/routa.ts configures",
					"Set logger: false to turn logging off.",
				);
			logger = configured;
			const value = budget(app.config);
			if (value === undefined) {
				fail("invalidShutdownTimeoutMs", phase);
				return;
			}
			timeout = value;
			await Promise.resolve();
			checkpoint();
			const project = await loadProject(
				async (file) => {
					checkpoint();

					const load = app.modules[file];
					if (!load) throw new Error("Missing application module. Run routa generate.");
					return load();
				},
				{ runtimeMode: "start" },
				{ config: app.config, logger },
			);

			checkpoint();
			phase = "initialization";
			const hono = await initializeApplication(
				project.routes,
				project.settled,
				project.services,
				project.config.env,
				scope,
				checkpoint,
			);
			checkpoint();
			phase = "listener";
			const handle = getRequestListener(
				async (request, { outgoing }) => {
					if (state !== "running") {
						const response = problem(
							"https://routa-ts.dev/problems/stopping",
							"Service Unavailable",
							503,
						);
						response.headers.set("connection", "close");
						response.headers.set(requestIdHeader, crypto.randomUUID());
						return response;
					}
					// Either half can settle first. A disconnected handler and a queued
					// response both retain the signal until the other half settles.
					const controller = new AbortController();
					active.add(controller);
					let oneSettled = false;
					function settleHalf() {
						if (!oneSettled) {
							oneSettled = true;
							return;
						}
						active.delete(controller);
						if (state === "stopping" && !active.size) drained.resolve();
					}
					pending.transmissions++;
					const sent = () => {
						outgoing.off("finish", sent);
						outgoing.off("close", sent);
						pending.transmissions--;
						settleHalf();
						if (state === "stopping" && !pending.transmissions) transmitted.resolve();
					};
					outgoing.once("finish", sent);
					outgoing.once("close", sent);

					let cleaning = false;
					pending.requestExecution++;
					requestLifetimes.set(request, {
						signal: controller.signal,
						cleaning() {
							cleaning = true;
							pending.requestExecution--;
							pending.requestCleanup++;
						},
						failed() {
							record({ code: "cleanupFailed", phase: "requestCleanup" });
						},
					});
					try {
						return await hono.fetch(request);
					} finally {
						if (cleaning) pending.requestCleanup--;
						else pending.requestExecution--;
						requestLifetimes.delete(request);
						settleHalf();
					}
				},
				{ overrideGlobalObjects: false },
			);
			const listener = createServer((req, res) => {
				void handle(req, res);
			});
			server = listener;
			const ready = Promise.withResolvers<void>();
			listener.on("error", () => {
				fail("listenerFailed", "listener");
				ready.resolve();
			});
			listener.once("close", () => ready.resolve());
			listener.listen(app.config.port ?? 3000, app.config.host ?? "127.0.0.1", () => {
				if (state !== "starting") {
					listener.close();
					return;
				}
				pending.initialization = 0;
				state = "running";
				const address = listener.address() as AddressInfo;
				started.resolve(address);
				ready.resolve();
				log("info", "api.started", "Routa API started.", {
					port: address.port,
					routes: project.routes.length,
				});
			});
			await ready.promise;
		} catch (error) {
			if (error !== interrupted)
				fail(
					environmentFailures.get(error as object)
						?? (phase === "listener" ? "listenerFailed" : "startupFailed"),
					phase,
				);
		} finally {
			pending.initialization = 0;
		}
	}
	const initialization = Promise.withResolvers<void>();
	void initialize().then(() => initialization.resolve());
	return Object.freeze({
		started: started.promise,
		closed: closed.promise,
		shutdown,
		get state(): State {
			return state;
		},
	});
}
