/// <reference lib="es2024.promise" />
import { setTimeout as delay } from "node:timers/promises";
import { createLogger } from "./logger.js";
import { createMiddleware, createRoute, requireAuth } from "./index.js";
import { z } from "zod";
import { connect, Server, type Socket } from "node:net";
import { once } from "node:events";
import * as diagnostics from "node:diagnostics_channel";
import { expect, it, vi } from "vite-plus/test";
import { createApplication } from "./hono.js";
import { startServer } from "./node.js";

function project(config: Record<string, unknown> = {}) {
	return {
		config: { logger: false as const, port: 0, ...config },
		modules: {
			".routa/routes.gen.ts": async () => ({ routaRoutes: [] }),
		},
	};
}

it("starts independent listeners and shares each shutdown", async () => {
	const app = project();
	const first = startServer(app);
	const second = startServer(app);
	expect(first.state).toBe("starting");
	try {
		const { port } = await first.started;
		await second.started;
		expect((await fetch("http://127.0.0.1:" + port)).status).toBe(404);
		const stop = first.shutdown();
		expect(first.state).toBe("stopping");
		expect(first.shutdown()).toBe(stop);
		const report = await stop;
		expect(report).toBe(await first.closed);
		const parts = [report, report.pending, report.failures, report.failureCounts];
		expect(parts.every((part) => Object.isFrozen(part))).toBe(true);
		expect(first.state).toBe("stopped");
		expect(second.state).toBe("running");
	} finally {
		await Promise.all([first.shutdown(), second.shutdown()]);
	}
});
it("interrupts a pending environment without calling later factories", async () => {
	const entered = Promise.withResolvers<void>();
	const env = Promise.withResolvers<object>();
	let built = false;
	const definition = servicesProject(() => {
		built = true;
		return { db: {} };
	}, 0);
	const server = startServer({
		...definition,
		config: {
			...definition.config,
			env: () => {
				entered.resolve();
				return env.promise;
			},
		},
	});
	await entered.promise;
	const stop = server.shutdown();
	expect(await stop).toMatchObject({ outcome: "deadlineExceeded", pending: { initialization: 1 } });
	await expect(server.started).rejects.toMatchObject({ code: "startupInterrupted" });
	env.resolve({});
	expect(await server.closed).toMatchObject({
		outcome: "completed",
		pending: { initialization: 0 },
	});
	expect(await server.shutdown()).toBe(await stop);
	expect(built).toBe(false);
});

function routed(run: (signal: AbortSignal) => Promise<void>, timeout = 0) {
	const app = project({ lifecycle: { shutdownTimeoutMs: timeout } });
	return {
		...app,
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaRoutes: [{ file: "route.ts", path: "/", methods: ["GET"] }],
			}),
			"route.ts": async () => ({
				default: {
					get: {
						responses: { ok: { status: 204 } },
						run: async ({ ctx }: { ctx: { signal: AbortSignal } }) => {
							await run(ctx.signal);
							return { type: "ok" };
						},
					},
				},
			}),
		},
	};
}
it("cancels but retains ignored work beyond connection closure", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	const server = startServer(
		routed(async (signal) => {
			entered.resolve(signal);
			await release.promise;
		}),
	);
	const { port } = await server.started;
	const request = fetch("http://127.0.0.1:" + port).catch(() => undefined);
	try {
		const signal = await entered.promise;
		const report = await server.shutdown();
		expect(report.pending).toMatchObject({ requestExecution: 1, transmissions: 1 });
		expect(signal.reason).toMatchObject({ reason: "shutdown" });
		await request;
		expect(server.state).toBe("stopping");
	} finally {
		release.resolve();
		await server.shutdown();
		await server.closed;
	}
});

it.each([{}, { lifecycle: {} }])("expires after 30 seconds by default with %j", async (config) => {
	const loading = Promise.withResolvers<void>();
	const env = Promise.withResolvers<object>();
	const loader = () => {
		loading.resolve();
		return env.promise;
	};
	const server = startServer(project({ ...config, env: loader }));
	await loading.promise;
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		let outcome: string | undefined;
		void server.shutdown().then((report) => (outcome = report.outcome));
		await vi.advanceTimersByTimeAsync(29_999);
		expect(outcome).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		expect(outcome).toBe("deadlineExceeded");
	} finally {
		vi.useRealTimers();
		env.resolve({});
		await server.closed;
	}
});

it.each([-1, 0.1, NaN, Infinity, 2 ** 31, "100", null])(
	"rejects timeout %s before env",
	async (shutdownTimeoutMs) => {
		let loaded = false;
		const server = startServer(
			project({
				lifecycle: { shutdownTimeoutMs },
				env: () => {
					loaded = true;
					return {};
				},
			}),
		);
		await expect(server.started).rejects.toEqual({
			code: "invalidShutdownTimeoutMs",
			phase: "configuration",
		});
		expect(loaded).toBe(false);
		expect((await server.closed).failureCount).toBe(1);
	},
);

function servicesProject(
	services: (args: { onCleanup: (fn: () => unknown) => void }) => unknown,
	timeout = 30,
) {
	return {
		...project({ services, lifecycle: { shutdownTimeoutMs: timeout } }),
		modules: {
			".routa/routes.gen.ts": async () => ({ routaRoutes: [], routaApplicationServices: ["db"] }),
		},
	};
}

it("reports startup promptly and counts failures even behind stalled sequential cleanup", async () => {
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const server = startServer(
		servicesProject(({ onCleanup }) => {
			onCleanup(() => events.push("last"));
			onCleanup(() => release.promise);
			for (let i = 0; i < 12; i++)
				onCleanup(() => {
					throw Error("private");
				});
			throw Error("private");
		}),
	);
	await expect(server.started).rejects.toEqual({ code: "startupFailed", phase: "initialization" });
	const snapshot = await server.shutdown();
	expect(snapshot).toMatchObject({
		outcome: "deadlineExceeded",
		primaryFailure: { code: "startupFailed" },
		failureCount: 13,
		pending: { applicationCleanup: 1, initialization: 0 },
	});
	expect(snapshot.failures).toHaveLength(10);
	expect(snapshot.failures.every((failure) => Object.isFrozen(failure))).toBe(true);
	expect(JSON.stringify(snapshot)).not.toContain("private");
	expect(events).toEqual([]);
	release.resolve();
	expect(await server.closed).toMatchObject({ outcome: "completed", failureCount: 13 });
	expect(events).toEqual(["last"]);
	expect(snapshot.pending.applicationCleanup).toBe(1);
});

it("releases resources acquired after interruption once without listening", async ({
	onTestFinished,
}) => {
	const factory = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const listen = vi.spyOn(Server.prototype, "listen");
	onTestFinished(() => listen.mockRestore());
	let count = 0;
	const server = startServer(
		servicesProject(async ({ onCleanup }) => {
			factory.resolve();
			await release.promise;
			onCleanup(() => count++);
			return { db: {} };
		}),
	);
	await factory.promise;
	const stop = server.shutdown();
	await expect(server.started).rejects.toMatchObject({ code: "startupInterrupted" });
	release.resolve();
	expect(await stop).toMatchObject({ outcome: "completed", failureCount: 0 });
	expect(count).toBe(1);
	expect(listen).not.toHaveBeenCalled();
});

it("tears down after an occupied port without stopping the existing listener", async () => {
	const first = startServer(project());
	try {
		const { port } = await first.started;
		const second = startServer(project({ port }));
		await expect(second.started).rejects.toEqual({ code: "addressInUse", phase: "listener" });
		expect((await second.closed).primaryFailure?.code).toBe("addressInUse");
		expect(first.state).toBe("running");
	} finally {
		await first.shutdown();
	}
});

it("refuses a pipelined request on a draining connection", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	const statuses: unknown[] = [];
	const app = routed(async (signal) => {
		calls++;
		entered.resolve(signal);
		await release.promise;
	}, 2000);
	const server = startServer({
		config: {
			...app.config,
			correlation: true,
			logger: createLogger({
				sink: (e) => {
					if (e.event === "http.response.prepared") statuses.push(e.data?.status);
				},
			}),
		},
		modules: {
			...app.modules,
			".routa/routes.gen.ts": async () => ({
				...(await app.modules[".routa/routes.gen.ts"]()),
				routaCorrelationHeader: "x-correlation-id",
			}),
		},
	});
	const { port } = await server.started;
	const socket = connect(port, "127.0.0.1");
	const request = "GET / HTTP/1.1\r\nHost: localhost\r\n\r\n";
	let text = "";
	socket.on("data", (chunk) => {
		text += String(chunk);
	});
	try {
		socket.write(request);
		const signal = await entered.promise;
		const stop = server.shutdown();
		socket.write(request.replace("Host:", "x-correlation-id: late\r\nHost:"));
		await new Promise((resolve) => setTimeout(resolve, 30));
		release.resolve();
		await once(socket, "close");
		expect(await stop).toMatchObject({ outcome: "completed" });
		expect(signal.aborted).toBe(false);
		expect(calls).toBe(1);
		expect(text).toContain("204 No Content");
		expect(text).toContain("503 Service Unavailable");
		expect(text.toLowerCase()).toContain("x-correlation-id: late");
		expect(statuses.sort()).toEqual([204, 503]);
	} finally {
		release.resolve();
		socket.destroy();
		await server.shutdown();
	}
});

it("treats a running listener error as fatal without exposing its text", async () => {
	const server = startServer(project());
	const { port } = await server.started;
	const channel = diagnostics.channel("net.server.socket");
	const inject = (message: unknown) => {
		const { socket } = message as { socket: { server: Server; localPort: number } };
		if (socket.localPort === port) {
			socket.server.emit("error", new Error("private"));
			socket.server.emit("error", Object.assign(new Error("later"), { code: "EADDRINUSE" }));
		}
	};
	channel.subscribe(inject);
	const socket = connect(port, "127.0.0.1");
	try {
		socket.end();
		const report = await server.shutdownReport;
		expect(server.shutdown()).toBe(server.shutdownReport);
		expect(await server.closed).toBe(report);
		expect(report.failureCount).toBe(2);
		expect(report.primaryFailure).toEqual({
			code: "listenerFailed",
			phase: "listener",
		});
	} finally {
		channel.unsubscribe(inject);
		socket.destroy();
		await server.shutdown();
	}
});

it("shares one signal and holds application services through interrupted request cleanup", async () => {
	const signals: AbortSignal[] = [];
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const events: string[] = [];
	const app = servicesProject(({ onCleanup }) => {
		onCleanup(() => events.push("app"));
		return { db: {} };
	});
	const server = startServer({
		...app,
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaApplicationServices: ["db"],
				routaRoutes: [
					{
						file: "route.ts",
						path: "/",
						methods: ["GET"],
						services: { methods: { get: { names: ["query"] } } },
					},
				],
			}),
			"route.ts": async () => ({
				default: {
					middleware: [
						createMiddleware({
							run: ({ ctx, next }) => {
								signals.push(ctx.signal);
								return next();
							},
						}),
					],
					get: createRoute({
						services: ({ ctx, onCleanup }) => {
							signals.push(ctx.signal);
							onCleanup(async () => {
								entered.resolve();
								await release.promise;
								events.push("request");
								throw Error("private");
							});
							return { query: 1 };
						},
						responses: { ok: { status: 204 } },
						run: ({ ctx }) => {
							signals.push(ctx.signal);
							return { type: "ok" };
						},
					}),
				},
			}),
		},
	});
	const { port } = await server.started;
	const listenerClosed = Promise.withResolvers<void>();
	const channel = diagnostics.channel("net.server.socket");
	// Node sets the accepting server on each socket it publishes here. It is not part of the
	// typed API, so this test reads it only to learn when the listener has closed.
	const observe = (message: unknown) => {
		const { socket } = message as { socket: Socket & { server?: Server } };
		if (socket.localPort === port) socket.server?.once("close", () => listenerClosed.resolve());
	};
	channel.subscribe(observe);
	const request = fetch(`http://127.0.0.1:${port}`).catch(() => undefined);
	try {
		await entered.promise;
		expect(signals).toHaveLength(3);
		expect(new Set(signals).size).toBe(1);
		expect(signals[0].aborted).toBe(false);
		const snapshot = await server.shutdown();
		expect(snapshot.pending).toMatchObject({
			requestExecution: 0,
			requestCleanup: 1,
			transmissions: 1,
		});
		// The connections and the listener have closed. The request still holds the services.
		// Fail clearly, instead of hanging, if Node stops publishing the accepting server.
		const closedInTime = await Promise.race([
			listenerClosed.promise.then(() => true),
			delay(5000, false, { ref: false }),
		]);
		expect(closedInTime).toBe(true);
		await new Promise((resolve) => setImmediate(resolve));
		expect(events).toEqual([]);
	} finally {
		channel.unsubscribe(observe);
		release.resolve();
		await server.shutdown();
		await request;
	}
	expect((await server.closed).failures).toEqual([
		{ code: "cleanupFailed", phase: "requestCleanup" },
	]);
	expect(events).toEqual(["request", "app"]);
}, 15_000);

it("keeps a stalled socket transmission distinct from handler work", async () => {
	let signal: AbortSignal | undefined;
	const server = startServer({
		...project({ lifecycle: { shutdownTimeoutMs: 20 } }),
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaRoutes: [{ file: "route.ts", path: "/", methods: ["GET"] }],
			}),
			"route.ts": async () => ({
				default: {
					get: createRoute({
						responses: { ok: { status: 200, schema: z.string() } },
						run: ({ ctx }) => {
							signal = ctx.signal;
							return { type: "ok", data: "a".repeat(16 * 1024 * 1024) };
						},
					}),
				},
			}),
		},
	});
	const { port } = await server.started;
	const socket = connect(port, "127.0.0.1");
	try {
		socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
		await once(socket, "readable");
		expect(String(socket.read(15))).toContain("200 OK");
		const report = await server.shutdown();
		expect(report).toMatchObject({
			outcome: "deadlineExceeded",
			pending: { requestExecution: 0, transmissions: 1 },
		});
		expect(signal?.reason).toMatchObject({ reason: "shutdown" });
		expect((await server.closed).pending.transmissions).toBe(0);
	} finally {
		socket.destroy();
		await server.shutdown();
	}
});

it("does not inspect thrown application values or depend on logger delivery", async () => {
	const thrown = new Proxy(
		{},
		{
			getPrototypeOf() {
				throw Error("secret");
			},
		},
	);
	const logger = createLogger({ sink: (): unknown => new Promise(() => {}) });
	let reports = 0;
	const app = servicesProject(() => {
		throw thrown;
	});
	const server = startServer({
		...app,
		config: {
			...app.config,
			logger,
			onRequestError: () => {
				reports++;
			},
		},
	});
	await expect(server.started).rejects.toMatchObject({ code: "startupFailed" });
	expect((await server.closed).failureCount).toBe(1);
	expect(reports).toBe(0);
}, 500);

it("keeps a disconnected handler live until the one shutdown deadline", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const observed = Promise.withResolvers<void>();
	let aborts = 0;
	const server = startServer(
		routed(async (signal) => {
			entered.resolve(signal);
			await new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => {
					aborts++;
					resolve();
				}),
			);
			observed.resolve();
		}, 80),
	);
	const { port } = await server.started;
	const socket = connect(port, "127.0.0.1");
	try {
		socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
		const signal = await entered.promise;
		socket.destroy();
		await once(socket, "close");
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(signal.aborted).toBe(false);
		const stop = server.shutdown();
		expect(signal.aborted).toBe(false);
		expect(server.shutdown()).toBe(stop);
		expect(await stop).toMatchObject({
			outcome: "deadlineExceeded",
			pending: { transmissions: 0, requestExecution: 1 },
		});
		await observed.promise;
		expect(aborts).toBe(1);
		expect((await server.closed).failureCount).toBe(0);
	} finally {
		socket.destroy();
		await server.shutdown();
	}
});

it("logs configuration and import failures through the configured safe logger", async () => {
	const events: string[] = [];
	const logger = createLogger({ sink: (event) => events.push(event.event) });
	const broken = startServer(project({ logger, lifecycle: { shutdownTimeoutMs: -1 } }));
	await broken.closed;
	const missing = startServer({ ...project({ logger }), modules: {} });
	await missing.closed;
	expect(events.filter((name) => name === "api.failed")).toHaveLength(2);
});

it("keeps a concurrent next() alive when a sibling task rejects", async () => {
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const events: string[] = [];
	const reports: unknown[] = [];
	const audit = Error("audit");
	const app = servicesProject(({ onCleanup }) => {
		onCleanup(() => events.push("released"));
		return { db: {} };
	});
	const server = startServer({
		...app,
		config: {
			...app.config,
			onRequestError: (e: unknown) => {
				reports.push(e);
			},
		},
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaApplicationServices: ["db"],
				routaRoutes: [{ file: "route.ts", path: "/", methods: ["GET"] }],
			}),
			"route.ts": async () => ({
				default: {
					middleware: [
						createMiddleware({
							run: async ({ next }) => {
								const [result] = await Promise.all([
									next(),
									entered.promise.then(() => {
										throw audit;
									}),
								]);
								return result;
							},
						}),
					],
					get: createRoute({
						responses: { ok: { status: 204 } },
						run: async ({ ctx }) => {
							entered.resolve();
							await release.promise;
							events.push(ctx.signal.aborted ? "aborted" : "running");
							return { type: "ok" };
						},
					}),
				},
			}),
		},
	});
	const { port } = await server.started;
	const request = fetch(`http://127.0.0.1:${port}`).catch(() => undefined);
	await entered.promise;
	try {
		const report = await server.shutdown();
		expect(report.pending.requestExecution).toBe(1);
		expect(events).toEqual([]);
	} finally {
		release.resolve();
		await server.closed;
		await request;
	}
	expect(events).toEqual(["aborted", "released"]);
	expect(reports).toEqual([audit]);
});

it.each(["direct", "timer", "unrelated", "getter"])(
	"distinguishes shutdown cancellation from application errors (%s)",
	async (kind) => {
		const entered = Promise.withResolvers<void>();
		const errors: unknown[] = [];
		const app = routed(async (signal) => {
			entered.resolve();
			if (kind === "timer") return delay(5000, undefined, { signal });
			await once(signal, "abort");
			if (kind === "getter")
				throw Object.defineProperty(Error("independent"), "cause", {
					get() {
						throw Error("private");
					},
				});
			throw kind === "direct" ? signal.reason : Error("independent", { cause: signal.reason });
		});
		const server = startServer({
			...app,
			config: {
				...app.config,
				onRequestError: (error: unknown) => {
					errors.push(error);
				},
			},
		});
		const { port } = await server.started;
		const request = fetch(`http://127.0.0.1:${port}`).catch(() => undefined);
		await entered.promise;
		await server.shutdown();
		await server.closed;
		await request;
		expect(errors).toHaveLength(kind === "timer" || kind === "direct" ? 0 : 1);
	},
);

it.each(["", "GET / HTTP/1.1\r\nHost: loca"])(
	"reaps sockets with no admitted work %j",
	async (bytes) => {
		const server = startServer(project({ lifecycle: { shutdownTimeoutMs: 250 } }));
		const socket = connect((await server.started).port, "127.0.0.1");
		try {
			await once(socket, "connect");
			socket.write(bytes);
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect((await server.shutdown()).outcome).toBe("completed");
		} finally {
			socket.destroy();
			await server.shutdown();
		}
	},
);

it("reports a factory that rethrows an earlier environment failure as a startup failure", async () => {
	const saved: unknown = await createApplication([], {
		env: () => {
			throw Error("private");
		},
	}).catch((error: unknown) => error);
	const server = startServer(
		servicesProject(() => {
			throw saved;
		}),
	);
	await expect(server.started).rejects.toEqual({ code: "startupFailed", phase: "initialization" });
	expect((await server.closed).primaryFailure).toEqual({
		code: "startupFailed",
		phase: "initialization",
	});
});

it("reports expiry when cleanup blocks past the budget", async () => {
	const server = startServer(
		servicesProject(({ onCleanup }) => {
			onCleanup(() => {
				const end = performance.now() + 60;
				while (performance.now() < end);
			});
			return { db: {} };
		}, 20),
	);
	await server.started;
	expect((await server.shutdown()).outcome).toBe("deadlineExceeded");
	expect((await server.closed).outcome).toBe("completed");
});

it("does not let a refusal that is still writing hold the drain", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const refused = Promise.withResolvers<void>();
	const app = routed(async () => {
		entered.resolve();
		await release.promise;
	}, 2000);
	const server = startServer({
		...app,
		config: {
			...app.config,
			logger: createLogger({
				sink: (event) => {
					if (event.event === "http.response.prepared" && event.data?.status === 503)
						refused.resolve();
				},
			}),
		},
	});
	const { port } = await server.started;
	const channel = diagnostics.channel("net.server.socket");
	// Writes that never complete stand in for a client that stopped reading.
	const stall = (message: unknown) => {
		const { socket } = message as { socket: Socket & Record<"_write" | "_writev", unknown> };
		if (socket.localPort === port) socket._write = socket._writev = () => {};
	};
	const admitted = fetch("http://127.0.0.1:" + port);
	let late: Socket | undefined;
	try {
		await entered.promise;
		const stop = server.shutdown();
		channel.subscribe(stall);
		late = connect(port, "127.0.0.1").on("error", () => {});
		late.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n");
		await refused.promise;
		release.resolve();
		expect((await admitted).status).toBe(204);
		expect(await stop).toMatchObject({ outcome: "completed", pending: { transmissions: 0 } });
	} finally {
		channel.unsubscribe(stall);
		release.resolve();
		late?.destroy();
		await server.shutdown();
	}
});

it("reports a failed loader as settled at immediate expiry", async () => {
	const server = startServer(
		project({
			lifecycle: { shutdownTimeoutMs: 0 },
			env: () => {
				throw Error("private");
			},
		}),
	);
	await expect(server.started).rejects.toMatchObject({ code: "ROUTA_ENV_LOAD_FAILED" });
	expect((await server.shutdown()).pending.initialization).toBe(0);
});
it("keeps pre-shutdown request failures out of application cleanup results", async () => {
	const app = servicesProject(({ onCleanup }) => {
		onCleanup(() => {
			throw Error("db");
		});
		return { db: {} };
	}, 1000);
	const server = startServer({
		...app,
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaApplicationServices: ["db"],
				routaRoutes: [
					{
						file: "route.ts",
						path: "/",
						methods: ["GET"],
						services: { routeFile: { names: ["item"] } },
					},
				],
			}),
			"route.ts": async () => ({
				default: {
					services: ({ onCleanup }: { onCleanup: (fn: () => void) => void }) => {
						for (let i = 0; i < 12; i++)
							onCleanup(() => {
								throw Error("request");
							});
						return { item: 1 };
					},
					get: { responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) },
				},
			}),
		},
	});
	try {
		const { port } = await server.started;
		expect((await fetch(`http://127.0.0.1:${port}`)).status).toBe(204);
	} finally {
		await server.shutdown();
	}
	expect(await server.closed).toMatchObject({
		failureCount: 1,
		failureCounts: { applicationCleanup: 1 },
		failures: [{ phase: "applicationCleanup" }],
	});
});

it.each([
	"src/routes/orders/route.ts",
	"src/routes/(private)/admin/route.ts",
	"src/routes/legacy.$id.ts",
])("identifies %s without disclosing the thrown error", async (file) => {
	const server = startServer({
		...project(),
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaRoutes: [{ file, path: "/orders", methods: ["GET"] }],
			}),
			[file]: async () => {
				throw Error("private exception");
			},
		},
	});
	await expect(server.started).rejects.toEqual({
		code: "moduleLoadFailed",
		phase: "configuration",
		file,
	});
	expect(JSON.stringify(await server.closed)).not.toContain("private exception");
});

it("settles queued pipelined responses when their socket closes", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let count = 0;
	const server = startServer(
		routed(async () => {
			if (++count === 3) entered.resolve();
			await release.promise;
		}, 500),
	);
	const { port } = await server.started;
	const disconnected = Promise.withResolvers<void>();
	const channel = diagnostics.channel("net.server.socket");
	const observe = (message: unknown) => {
		const { socket } = message as { socket: Socket };
		if (socket.localPort === port) socket.once("close", () => disconnected.resolve());
	};
	channel.subscribe(observe);
	const socket = connect(port, "127.0.0.1");
	try {
		socket.write("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n".repeat(3));
		await entered.promise;
		socket.destroy();
		await disconnected.promise;
		release.resolve();
		const report = await server.shutdown();
		expect(report).toMatchObject({
			outcome: "completed",
			pending: { transmissions: 0, requestExecution: 0 },
		});
		expect(await server.closed).toBe(report);
	} finally {
		channel.unsubscribe(observe);
		socket.destroy();
		release.resolve();
		await server.shutdown();
	}
});

it.each(["complete", "stalled"])("delivers an early rejection during a %s upload", async (mode) => {
	const server = startServer({
		...project({ lifecycle: { shutdownTimeoutMs: 2000 } }),
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaRoutes: [{ file: "route.ts", path: "/", methods: ["POST"] }],
			}),
			"route.ts": async () => ({
				default: {
					post: {
						middleware: [
							{
								rejects: { no: { status: 401 } },
								run: () => {
									void server.shutdown();
									return { type: "no" };
								},
							},
						],
						responses: { ok: { status: 204 } },
						run: () => ({ type: "ok" }),
					},
				},
			}),
		},
	});
	const socket = connect((await server.started).port, "127.0.0.1");
	try {
		const body = Buffer.alloc(5_000_000);
		socket.write(
			"POST / HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: "
				+ body.length
				+ "\r\n\r\n",
		);
		if (!socket.write(mode === "complete" ? body : body.subarray(0, 1)))
			await once(socket, "drain");
		let head = "";
		while (!head.includes("\r\n")) head += String((await once(socket, "data"))[0]);
		expect(head).toMatch(/^HTTP\/1.1 401/);
		expect((await server.shutdown()).outcome).toBe("completed");
	} finally {
		socket.destroy();
		await server.shutdown();
	}
});

it.each([{}, { default: {} }])("identifies an invalid route export %j", async (module) => {
	const file = "src/routes/orders/route.ts";
	const server = startServer({
		...project(),
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaRoutes: [{ file, path: "/orders", methods: ["GET"] }],
			}),
			[file]: async () => module,
		},
	});
	await expect(server.started).rejects.toEqual({
		code: "projectMismatch",
		phase: "configuration",
		file,
	});
	expect((await server.closed).primaryFailure?.file).toBe(file);
});

it.each(["missing export", "unlisted guard"])("identifies a middleware %s", async (problem) => {
	const file = "src/routes/middleware.ts";
	const server = startServer({
		...project(),
		modules: {
			".routa/routes.gen.ts": async () => ({
				routaAuthenticationSchemes: ["userToken"],
				routaRoutes: [
					{
						file: "route.ts",
						path: "/",
						methods: ["GET"],
						middlewareFiles: [file],
						middleware: problem === "missing export" ? [{ file, name: "audit" }] : [],
					},
				],
			}),
			"route.ts": async () => ({
				default: { get: { responses: { ok: { status: 204 } }, run: () => ({ type: "ok" }) } },
			}),
			[file]: async () => (problem === "missing export" ? {} : { signedIn: requireAuth() }),
		},
	});
	await expect(server.started).rejects.toEqual({
		code: "projectMismatch",
		phase: "configuration",
		file,
	});
	await server.closed;
});
