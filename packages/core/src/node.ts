import { isNativeError } from "node:util/types";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { getRequestListener } from "@hono/node-server";
import { initializeApplication, environmentFailures, stoppingResponder } from "./hono-runtime.js";
import { requestLifetimes } from "./request-lifecycle.js";
import { RequestCancellationError, type RoutaConfig } from "./index.js";
import type { RoutaLogger } from "./logger.js";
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
type Failure = Readonly<{ code: string; phase: Phase; file?: string; reason?: string }>;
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
		failureCounts: Readonly<Partial<Record<Phase, number>>>;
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
	let unfinishedUploads = 0;
	// Refusals still writing. They are best effort: never part of the drain or its report.
	let unsentRefusals = 0;
	let expired = false;
	let loadingEnvironment = false;
	let began = 0;
	let primaryFailure: Failure | undefined;
	const failures: Failure[] = [];
	const failureCounts: Partial<Record<Phase, number>> = {};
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
		failureCounts[failure.phase] = (failureCounts[failure.phase] ?? 0) + 1;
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
			failureCounts: Object.freeze({ ...failureCounts }),
			failureCount,
		});
	}
	function expire() {
		expired = true;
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
			const listener = server;
			if (!listener) return resolve();
			// A client may still be writing before reading an early response, and a refusal
			// may still be writing. Give Node a short chance to close normally, reserving
			// time for application cleanup. close() stops new connections meanwhile.
			const remaining = timeout - (performance.now() - began);
			const grace = unfinishedUploads || unsentRefusals ? Math.min(100, remaining / 4) : 0;
			let reap: ReturnType<typeof setTimeout> | undefined;
			listener.close(() => {
				clearTimeout(reap);
				resolve();
			});
			if (grace > 0) reap = setTimeout(() => listener.closeAllConnections(), grace);
			else listener.closeAllConnections();
		});
		await Promise.all([initialization.promise, disconnected]);
		if (active.size) await drained.promise;
		pending.applicationCleanup = 1;
		await scope.release().catch(() => {
			/* Each failure was recorded as it occurred. */
		});
		pending.applicationCleanup = 0;
		clearTimeout(timer);
		// Blocking JavaScript can keep the timer from running after the budget elapses.
		if (!expired && performance.now() - began >= timeout) expire();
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
	function fail(code: string, phase: Phase, file?: string, reason?: "EACCES" | "EADDRNOTAVAIL") {
		if (state === "stopped") return;
		pending.initialization = 0;
		// Only report bounded, project-relative generated keys. Never expose import errors or URLs.
		const source =
			typeof file === "string"
			&& file.length <= 240
			&& /^(?:src\/(?:[a-zA-Z0-9_.$()-]+\/)*[a-zA-Z0-9_.$-]+\.ts|\.routa\/routes\.gen\.ts)$/.test(
				file,
			)
			&& !file.includes("..")
				? file
				: undefined;
		const failure = Object.freeze({
			code,
			phase,
			...(source && { file: source }),
			...(reason && { reason }),
		});
		primaryFailure ??= failure;
		record(failure);
		void shutdown();
	}
	function checkpoint() {
		if (state !== "starting") throw interrupted;
	}
	const interrupted = Symbol();
	function handleRequests(
		hono: Awaited<ReturnType<typeof initializeApplication>>,
		stopping: ReturnType<typeof stoppingResponder>,
	) {
		// Early Node 24 releases omit response close events for queued pipelined
		// requests. Share one socket listener across the entire pipeline.
		const transmissions = new WeakMap<Socket, Set<() => void>>();
		return getRequestListener(
			async (request, { incoming, outgoing }) => {
				const admitted = state === "running";
				// Either half can settle first. A disconnected handler and a queued
				// response both retain the signal until the other half settles.
				const controller = new AbortController();
				if (admitted) active.add(controller);
				let oneSettled = false;
				function settleHalf() {
					if (!oneSettled) {
						oneSettled = true;
						return;
					}
					active.delete(controller);
					if (state === "stopping" && !active.size) drained.resolve();
				}
				if (admitted) pending.transmissions++;
				else unsentRefusals++;
				const socket = incoming.socket;
				let queue = transmissions.get(socket);
				if (!queue) {
					const responses = new Set<() => void>();
					transmissions.set(socket, responses);
					socket.once("close", () => {
						for (const settle of responses) settle();
					});
					queue = responses;
				}
				const sent = () => {
					if (!queue.delete(sent)) return;
					outgoing.off("finish", sent);
					outgoing.off("close", sent);
					if (!incoming.complete && !socket.destroyed) {
						unfinishedUploads++;
						incoming.once("close", () => {
							unfinishedUploads--;
						});
					}
					if (admitted) pending.transmissions--;
					else unsentRefusals--;
					settleHalf();
					if (state === "stopping" && !pending.transmissions) transmitted.resolve();
				};
				queue.add(sent);
				outgoing.once("finish", sent);
				outgoing.once("close", sent);

				if (!admitted) {
					settleHalf();
					return stopping.fetch(request);
				}
				let cleaning = false;
				pending.requestExecution++;
				requestLifetimes.set(request, {
					signal: controller.signal,
					isCancellation(error) {
						const { signal } = controller;
						if (!signal.aborted) return false;
						if (error === signal.reason) return true;
						// Node timers wrap the reason. Inspect only native error data properties,
						// without invoking application getters or proxy traps.
						return (
							isNativeError(error)
							&& Object.getOwnPropertyDescriptor(error, "name")?.value === "AbortError"
							&& Object.getOwnPropertyDescriptor(error, "cause")?.value === signal.reason
						);
					},
					cleaning() {
						cleaning = true;
						pending.requestExecution--;
						pending.requestCleanup++;
					},
					failed() {
						if (state === "stopping") record({ code: "cleanupFailed", phase: "requestCleanup" });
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
	}
	async function initialize() {
		let phase: Phase = "configuration";
		let code = "invalidLogger";
		let failedModule: string | undefined;
		try {
			const configured = projectLogger(app.config);
			if (configured !== undefined)
				assertCreatedLogger(
					configured,
					"src/routa.ts configures",
					"Set logger: false to turn logging off.",
				);
			logger = configured;
			code = "invalidShutdownTimeoutMs";
			const value = budget(app.config);
			if (value === undefined) {
				fail("invalidShutdownTimeoutMs", phase);
				return;
			}
			timeout = value;
			await Promise.resolve();
			checkpoint();
			code = "projectMismatch";
			const project = await loadProject(
				async (file) => {
					checkpoint();

					const load = app.modules[file];
					if (!load) {
						failedModule = file;
						code = "missingModule";
						throw new Error();
					}
					try {
						return await load();
					} catch {
						failedModule = file;
						code = "moduleLoadFailed";
						throw new Error();
					}
				},
				{ runtimeMode: "start" },
				{
					config: app.config,
					logger,
					onInvalidExport(file) {
						failedModule = file;
					},
				},
			);

			checkpoint();
			phase = "initialization";
			code = "startupFailed";
			loadingEnvironment = true;
			const hono = await initializeApplication(
				project.routes,
				project.settled,
				project.services,
				project.config.env,
				scope,
				() => {
					// The first checkpoint follows the environment loader.
					loadingEnvironment = false;
					checkpoint();
				},
			);
			checkpoint();
			phase = "listener";
			code = "listenerFailed";
			const port = app.config.port ?? 3000;
			if (!Number.isInteger(port) || port < 0 || port > 65535) {
				fail("invalidPort", phase);
				return;
			}
			const stopping = stoppingResponder(project.settled);
			const handle = handleRequests(hono, stopping);
			const listener = createServer((req, res) => {
				void handle(req, res);
			});
			server = listener;
			const ready = Promise.withResolvers<void>();
			listener.on("error", (error: NodeJS.ErrnoException) => {
				let code: string | undefined;
				try {
					code = error.code;
				} catch {
					// A throwing accessor must not prevent shutdown.
				}
				const reason =
					code === "EADDRINUSE"
						? "addressInUse"
						: code === "ENOTFOUND"
							? "hostNotFound"
							: "listenerFailed";
				fail(
					reason,
					"listener",
					undefined,
					code === "EACCES" || code === "EADDRNOTAVAIL" ? code : undefined,
				);
				ready.resolve();
			});
			listener.once("close", () => ready.resolve());
			listener.listen(port, app.config.host ?? "127.0.0.1", () => {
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
			// Only this attempt's loader names an environment code. A factory may rethrow one.
			const environment = loadingEnvironment ? environmentFailures.get(error as object) : undefined;
			if (error !== interrupted) fail(environment ?? code, phase, failedModule);
		} finally {
			pending.initialization = 0;
		}
	}
	const initialization = Promise.withResolvers<void>();
	void initialize().then(() => initialization.resolve());
	return Object.freeze({
		started: started.promise,
		closed: closed.promise,
		shutdownReport: bounded.promise,
		shutdown,
		get state(): State {
			return state;
		},
	});
}
