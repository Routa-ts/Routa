/// <reference lib="es2024.promise" />
import { createLogger } from "./logger.js";
import { createMiddleware, createRoute } from "./index.js";
import { z } from "zod";
import { connect, type Server } from "node:net";
import { once } from "node:events";
import * as diagnostics from "node:diagnostics_channel";
import { expect, it } from "vite-plus/test";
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
		expect(await stop).toBe(await first.closed);
		expect(first.state).toBe("stopped");
		expect(second.state).toBe("running");
	} finally {
		await Promise.all([first.shutdown(), second.shutdown()]);
	}
});
it("interrupts a pending environment without calling later factories", async () => {
	const entered = Promise.withResolvers<void>();
	const env = Promise.withResolvers<object>();
	const server = startServer(
		project({
			lifecycle: { shutdownTimeoutMs: 0 },
			env: () => {
				entered.resolve();
				return env.promise;
			},
		}),
	);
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
	expect(JSON.stringify(snapshot)).not.toContain("private");
	expect(events).toEqual([]);
	release.resolve();
	expect(await server.closed).toMatchObject({ outcome: "completed", failureCount: 13 });
	expect(events).toEqual(["last"]);
	expect(snapshot.pending.applicationCleanup).toBe(1);
});

it("releases resources acquired after interruption once without listening", async () => {
	const factory = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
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
});

it("tears down after an occupied port without stopping the existing listener", async () => {
	const first = startServer(project());
	try {
		const { port } = await first.started;
		const second = startServer(project({ port }));
		await expect(second.started).rejects.toEqual({ code: "listenerFailed", phase: "listener" });
		expect((await second.closed).primaryFailure?.code).toBe("listenerFailed");
		expect(first.state).toBe("running");
	} finally {
		await first.shutdown();
	}
});

it("refuses a pipelined request on a draining connection", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const release = Promise.withResolvers<void>();
	let calls = 0;
	const server = startServer(
		routed(async (signal) => {
			calls++;
			entered.resolve(signal);
			await release.promise;
		}, 2000),
	);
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
		socket.write(request);
		await new Promise((resolve) => setTimeout(resolve, 30));
		release.resolve();
		await once(socket, "close");
		expect(await stop).toMatchObject({ outcome: "completed" });
		expect(signal.aborted).toBe(false);
		expect(calls).toBe(1);
		expect(text).toContain("204 No Content");
		expect(text).toContain("503 Service Unavailable");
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
		if (socket.localPort === port) socket.server.emit("error", new Error("private"));
	};
	channel.subscribe(inject);
	const socket = connect(port, "127.0.0.1");
	try {
		socket.end();
		expect((await server.closed).primaryFailure).toEqual({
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
		expect(events).toEqual([]);
	} finally {
		release.resolve();
		await server.shutdown();
		await request;
	}
	expect((await server.closed).failures).toEqual([
		{ code: "cleanupFailed", phase: "requestCleanup" },
	]);
	expect(events).toEqual(["request", "app"]);
});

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
