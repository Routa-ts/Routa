import { describe, expect, it } from "vite-plus/test";
import { expectNoLeak } from "@routa-ts/contract-rules/testing";
import { z } from "zod";
import { createHonoApp } from "./hono.js";
import { createMiddleware, createRoute, createRouteRootFactory } from "./index.js";
import { createLogger, type RoutaLogEvent } from "./logger.js";

describe("createHonoApp", () => {
	it("runs route contracts through Hono and maps response status", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/users/:id",
				contract: createRoute({
					input: {
						params: z.object({ id: z.string() }),
						query: z.object({ includePosts: z.string().optional() }),
					},
					responses: {
						success: {
							status: 200,
							schema: z.object({ id: z.string(), includePosts: z.boolean() }),
						},
					},
					run: async ({ input }) => ({
						type: "success",
						data: {
							id: input.params.id,
							includePosts: input.query.includePosts === "true",
						},
					}),
				}),
			},
		]);

		const response = await app.request("/users/123?includePosts=true");

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ id: "123", includePosts: true });
	});

	it("returns an empty body for bodyless statuses", async () => {
		const app = createHonoApp([
			{
				method: "delete",
				path: "/users/:id",
				contract: createRoute({
					input: {
						params: z.object({ id: z.string() }),
					},
					responses: {
						success: { status: 204 },
					},
					run: async () => ({ type: "success" }),
				}),
			},
		]);

		const response = await app.request("/users/123", { method: "DELETE" });

		expect(response.status).toBe(204);
		expect(response.headers.get("content-type")).toBeNull();
		await expect(response.text()).resolves.toBe("");
	});

	it("matches static segments before a dynamic segment registered first", async () => {
		const named = (name: string) =>
			createRoute({
				responses: { success: { status: 200, schema: z.object({ route: z.string() }) } },
				run: () => ({ type: "success", data: { route: name } }),
			});
		const app = createHonoApp([
			{ method: "get", path: "/:slug", contract: named("slug") },
			{
				method: "head",
				path: "/:slug",
				contract: createRoute({
					responses: { success: { status: 204 } },
					run: () => ({ type: "success" }),
				}),
			},
			{ method: "get", path: "/:slug/stats", contract: named("slug-stats") },
			{ method: "get", path: "/links/:id", contract: named("link") },
			{ method: "get", path: "/links/new", contract: named("new-link") },
			{ method: "get", path: "/status", contract: named("status") },
			{ method: "post", path: "/links", contract: named("create-link") },
		]);

		const route = async (path: string) =>
			((await (await app.request(path)).json()) as { route: string }).route;

		await expect(route("/status")).resolves.toBe("status");
		await expect(route("/abc")).resolves.toBe("slug");
		await expect(route("/links/new")).resolves.toBe("new-link");
		await expect(route("/links/42")).resolves.toBe("link");
		await expect(route("/links/stats")).resolves.toBe("link");
		await expect(route("/abc/stats")).resolves.toBe("slug-stats");
		expect((await app.request("/status", { method: "HEAD" })).status).toBe(200);
		expect((await app.request("/links")).status).toBe(405);
		expect((await app.request("/status", { method: "OPTIONS" })).headers.get("allow")).toBe(
			"GET, HEAD, OPTIONS",
		);
		expect((await app.request("/abc", { method: "HEAD" })).status).toBe(204);
	});

	it("keeps every method of a path ahead of that path's 405 when paths interleave", async () => {
		const ok = createRoute({
			responses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
			run: () => ({ type: "success", data: { ok: true } }),
		});
		const app = createHonoApp([
			{ method: "get", path: "/b", contract: ok },
			{ method: "get", path: "/a", contract: ok },
			{ method: "get", path: "/c", contract: ok },
			{ method: "post", path: "/b", contract: ok },
			{ method: "post", path: "/a", contract: ok },
		]);

		expect((await app.request("/a", { method: "POST" })).status).toBe(200);
		expect((await app.request("/b", { method: "POST" })).status).toBe(200);
		expect((await app.request("/c", { method: "POST" })).status).toBe(405);
	});

	it("orders mixed-depth paths the same way whatever unrelated routes exist", async () => {
		const named = (name: string) =>
			createRoute({
				responses: { success: { status: 200, schema: z.object({ route: z.string() }) } },
				run: () => ({ type: "success", data: { route: name } }),
			});
		const routes = [
			{ method: "get" as const, path: "/a/:id/a", contract: named("a-id-a") },
			{ method: "get" as const, path: "/b/a/b", contract: named("b-a-b") },
			{ method: "get" as const, path: "/b", contract: named("b") },
			{ method: "get" as const, path: "/a/:id/:tail", contract: named("a-id-tail") },
		];
		const orders = (items: typeof routes): (typeof routes)[] =>
			items.length <= 1
				? [items]
				: items.flatMap((item, index) =>
						orders([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
							item,
							...rest,
						]),
					);

		const head = createRoute({
			responses: { success: { status: 204 } },
			run: () => ({ type: "success" }),
		});

		// Explicit HEAD contracts add routes that sort beside each GET, which exposed the cycle.
		for (const order of orders(routes)) {
			const withHead = order.flatMap((route) => [
				route,
				{ method: "head" as const, path: route.path, contract: head },
			]);
			const response = await createHonoApp(withHead).request("/a/x/a");
			await expect(response.json()).resolves.toEqual({ route: "a-id-a" });
		}
	});

	it("prefers an explicit HEAD contract over a same-shape GET with another parameter name", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/:a",
				contract: createRoute({
					responses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
					run: () => ({ type: "success", data: { ok: true } }),
				}),
			},
			{
				method: "head",
				path: "/:z",
				contract: createRoute({
					responses: { success: { status: 204 } },
					run: () => ({ type: "success" }),
				}),
			},
		]);

		expect((await app.request("/x", { method: "HEAD" })).status).toBe(204);
		expect((await app.request("/x")).status).toBe(200);
	});

	it("answers every method of same-shape dynamic paths before their 405", async () => {
		const ok = createRoute({
			responses: { success: { status: 200, schema: z.object({ ok: z.boolean() }) } },
			run: () => ({ type: "success", data: { ok: true } }),
		});
		const app = createHonoApp([
			{ method: "get", path: "/:slug", contract: ok },
			{ method: "post", path: "/:id", contract: ok },
		]);

		expect((await app.request("/x")).status).toBe(200);
		expect((await app.request("/x", { method: "POST" })).status).toBe(200);
		const put = await app.request("/x", { method: "PUT" });
		expect(put.status).toBe(405);
		expect(put.headers.get("allow")).toBe("GET, HEAD, OPTIONS, POST");
	});

	it("prefers an explicit HEAD contract over Hono's GET fallback", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: () => ({ type: "success", data: { ok: true } }),
				}),
			},
			{
				method: "head",
				path: "/status",
				contract: createRoute({
					responses: {
						success: { status: 204 },
					},
					run: () => ({ type: "success" }),
				}),
			},
		]);

		const headResponse = await app.request("/status", { method: "HEAD" });
		const getResponse = await app.request("/status");

		expect(headResponse.status).toBe(204);
		expect(getResponse.status).toBe(200);
		await expect(getResponse.json()).resolves.toEqual({ ok: true });
	});

	it("returns problem details for validation failures", async () => {
		const app = createHonoApp([
			{
				method: "post",
				path: "/users",
				contract: createRoute({
					input: {
						body: z.object({ name: z.string() }),
					},
					responses: {
						success: {
							status: 201,
							schema: z.object({ id: z.string() }),
						},
					},
					run: async () => ({ type: "success", data: { id: "user_1" } }),
				}),
			},
		]);

		const response = await app.request("/users", {
			method: "POST",
			body: JSON.stringify({ name: 1 }),
			headers: { "content-type": "application/json" },
		});

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({
			title: "Validation failed",
			status: 400,
		});
	});

	it("requires seconds in date-time request fields", async () => {
		const app = createHonoApp([
			{
				method: "post",
				path: "/events",
				contract: createRoute({
					input: {
						body: z.object({ createdAt: z.iso.datetime() }),
					},
					responses: {
						accepted: {
							status: 200,
							schema: z.object({ createdAt: z.string() }),
						},
					},
					run: ({ input }) => ({ type: "accepted", data: input.body }),
				}),
			},
		]);

		const request = (createdAt: string) =>
			app.request("/events", {
				method: "POST",
				body: JSON.stringify({ createdAt }),
				headers: { "content-type": "application/json" },
			});

		const missingSeconds = await request("2026-09-25T12:30Z");
		expect(missingSeconds.status).toBe(400);
		await expect(missingSeconds.json()).resolves.toMatchObject({
			title: "Validation failed",
			status: 400,
		});

		const fullTimestamp = await request("2026-09-25T12:30:00Z");
		expect(fullTimestamp.status).toBe(200);
		await expect(fullTimestamp.json()).resolves.toEqual({ createdAt: "2026-09-25T12:30:00Z" });
	});

	it("runs middleware and accumulates context for the handler", async () => {
		const requireAuth = createMiddleware({
			provides: {
				user: z.object({ id: z.string() }),
			},
			run: ({ next }) => next({ user: { id: "user_1" } }),
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/me",
				contract: createRoute({
					middleware: [requireAuth],
					responses: {
						success: {
							status: 200,
							schema: z.object({ id: z.string() }),
						},
					},
					run: ({ ctx }) => ({
						type: "success",
						data: { id: ctx.user.id },
					}),
				}),
			},
		]);

		const response = await app.request("/me");

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ id: "user_1" });
	});

	it("stops the request when middleware returns a rejection response", async () => {
		const requireAuth = createMiddleware({
			rejects: {
				unauthorized: {
					status: 401,
					schema: z.object({ message: z.string() }),
				},
			},
			run: () => ({ type: "unauthorized", data: { message: "No token" } }),
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/me",
				contract: createRoute({
					middleware: [requireAuth],
					responses: {
						success: {
							status: 200,
							schema: z.object({ id: z.string() }),
						},
					},
					run: () => ({ type: "success", data: { id: "user_1" } }),
				}),
			},
		]);

		const response = await app.request("/me");

		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({ message: "No token" });
	});

	it("returns problem details for unknown handler response types", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: () => ({ type: "missing", data: { ok: true } }) as never,
				}),
			},
		]);

		const response = await app.request("/status");

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toMatchObject({
			title: "Invalid handler output",
			status: 500,
		});
	});

	it("validates responses in development and logs safe structured issue paths", async () => {
		const events: RoutaLogEvent[] = [];
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: {
								status: 200,
								schema: z.object({ profile: z.object({ id: z.string() }) }),
							},
						},
						run: () =>
							({
								type: "success",
								data: { profile: { id: 123, secret: "database-secret" } },
							}) as never,
					}),
				},
			],
			{
				runtimeMode: "dev",
				logger: createLogger({ sink: (event) => events.push(event) }),
			},
		);

		const response = await app.request("/status");
		const body = await response.json();

		expect(response.status).toBe(500);
		expect(body).toEqual({
			type: "https://routa-ts.dev/problems/handler-output",
			title: "Invalid handler output",
			status: 500,
		});
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					event: "http.error",
					data: expect.objectContaining({
						issueCount: 1,
						issueCodes: ["invalid_type"],
					}),
				}),
			]),
		);
		expectNoLeak(events, "database-secret");
	});

	it("validates production responses when configured as always", async () => {
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: { status: 200, schema: z.object({ ok: z.boolean() }) },
						},
						run: () => ({ type: "success", data: { ok: "yes" } }) as never,
					}),
				},
			],
			{ runtimeMode: "start", responseValidation: "always" },
		);

		const response = await app.request("/status");

		expect(response.status).toBe(500);
	});

	it("skips response schemas in production under the development policy", async () => {
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: { status: 200, schema: z.object({ ok: z.boolean() }) },
						},
						run: () => ({ type: "success", data: { ok: "yes" } }) as never,
					}),
				},
			],
			{ runtimeMode: "start", responseValidation: "development" },
		);

		const response = await app.request("/status");

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ ok: "yes" });
	});

	it("never sends a parsed value that differs from the handler value", async () => {
		const events: RoutaLogEvent[] = [];
		const routes = [
			{
				method: "get" as const,
				path: "/profile",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							// @ts-expect-error Response schemas must not change values.
							schema: z.object({ name: z.string().transform((name) => name.toUpperCase()) }),
						},
					},
					run: () => ({ type: "success", data: { name: "Jane Sentinel" } }),
				}),
			},
		];
		const developmentApp = createHonoApp(routes, {
			runtimeMode: "dev",
			logger: createLogger({ sink: (event) => events.push(event) }),
		});
		const productionApp = createHonoApp(routes, {
			runtimeMode: "start",
			responseValidation: "development",
		});
		const alwaysApp = createHonoApp(routes, {
			runtimeMode: "start",
			responseValidation: "always",
		});

		const development = await developmentApp.request("/profile");
		expect(development.status).toBe(500);
		await expect(development.json()).resolves.toMatchObject({
			title: "Invalid handler output",
			status: 500,
		});
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					event: "http.error",
					data: expect.objectContaining({
						issueCount: 1,
						issueCodes: ["response_value_changed"],
					}),
				}),
			]),
		);
		expectNoLeak(events, "JANE SENTINEL");

		const production = await productionApp.request("/profile");
		expect(production.status).toBe(200);
		await expect(production.json()).resolves.toEqual({ name: "Jane Sentinel" });

		expect((await alwaysApp.request("/profile")).status).toBe(500);
	});

	it("validates middleware rejection responses", async () => {
		const rejectInvalidData = createMiddleware({
			rejects: {
				unauthorized: {
					status: 401,
					schema: z.object({ message: z.string() }),
				},
			},
			run: () => ({ type: "unauthorized", data: { message: 401 } }) as never,
		});
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/secure",
					contract: createRoute({
						middleware: [rejectInvalidData],
						responses: {
							success: { status: 200, schema: z.object({ ok: z.boolean() }) },
						},
						run: () => ({ type: "success", data: { ok: true } }),
					}),
				},
			],
			{ runtimeMode: "dev" },
		);

		const response = await app.request("/secure");

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toMatchObject({
			title: "Invalid handler output",
			status: 500,
		});
	});

	it("does not pass through Response objects thrown by handlers", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/raw",
				contract: createRoute({
					responses: {
						success: { status: 200, schema: z.object({ ok: z.boolean() }) },
					},
					run: () => {
						throw new Response("sensitive raw body", { status: 418 });
					},
				}),
			},
		]);

		const response = await app.request("/raw");
		const body = await response.json();

		expect(response.status).toBe(500);
		expect(body).toEqual({
			type: "https://routa-ts.dev/problems/internal",
			title: "Internal Server Error",
			status: 500,
		});
		expectNoLeak(body, "sensitive raw body");
	});

	it("rejects unsupported request body media types", async () => {
		const app = createHonoApp([
			{
				method: "post",
				path: "/users",
				contract: createRoute({
					input: {
						body: z.object({ name: z.string() }),
					},
					responses: {
						success: {
							status: 201,
							schema: z.object({ id: z.string() }),
						},
					},
					run: async () => ({ type: "success", data: { id: "user_1" } }),
				}),
			},
		]);

		const response = await app.request("/users", {
			method: "POST",
			body: "name=Jane",
			headers: { "content-type": "application/x-www-form-urlencoded" },
		});

		expect(response.status).toBe(415);
	});

	it("accepts application/*+json request body content types", async () => {
		const app = createHonoApp([
			{
				method: "post",
				path: "/users",
				contract: createRoute({
					input: {
						body: z.object({ name: z.string() }),
					},
					responses: {
						success: {
							status: 201,
							schema: z.object({ id: z.string(), name: z.string() }),
						},
					},
					run: async ({ input }) => ({
						type: "success",
						data: { id: "user_1", name: input.body.name },
					}),
				}),
			},
		]);

		const response = await app.request("/users", {
			method: "POST",
			body: JSON.stringify({ name: "Jane" }),
			headers: { "content-type": "application/vnd.api+json" },
		});

		expect(response.status).toBe(201);
		await expect(response.json()).resolves.toEqual({ id: "user_1", name: "Jane" });
	});

	it("rejects invalid request body media type tokens", async () => {
		const app = createHonoApp([
			{
				method: "post",
				path: "/users",
				contract: createRoute({
					input: {
						body: z.object({ name: z.string() }),
					},
					responses: {
						success: {
							status: 201,
							schema: z.object({ id: z.string() }),
						},
					},
					run: async () => ({ type: "success", data: { id: "user_1" } }),
				}),
			},
		]);

		const response = await app.request("/users", {
			method: "POST",
			body: JSON.stringify({ name: "Jane" }),
			headers: { "content-type": "text/application/json" },
		});

		expect(response.status).toBe(415);
	});

	it("returns problem details for malformed JSON request bodies", async () => {
		const app = createHonoApp([
			{
				method: "post",
				path: "/users",
				contract: createRoute({
					input: {
						body: z.object({ name: z.string() }),
					},
					responses: {
						success: {
							status: 201,
							schema: z.object({ id: z.string() }),
						},
					},
					run: async () => ({ type: "success", data: { id: "user_1" } }),
				}),
			},
		]);

		const response = await app.request("/users", {
			method: "POST",
			body: "{",
			headers: { "content-type": "application/json" },
		});

		expect(response.status).toBe(400);
		await expect(response.json()).resolves.toMatchObject({
			title: "Invalid JSON body",
			status: 400,
		});
	});

	it("reuses parsed request bodies for middleware and route input", async () => {
		const requireTenant = createMiddleware({
			input: {
				body: z.object({ tenantId: z.string() }),
			},
			provides: {
				tenant: z.string(),
			},
			run: ({ input, next }) => next({ tenant: input.body.tenantId }),
		});
		const app = createHonoApp([
			{
				method: "post",
				path: "/users",
				contract: createRouteRootFactory<{ "/users": { post: { tenant: string } } }>()("/users")({
					post: createRoute({
						middleware: [requireTenant],
						input: {
							body: z.object({ tenantId: z.string(), name: z.string() }),
						},
						responses: {
							success: {
								status: 201,
								schema: z.object({ tenantId: z.string(), name: z.string() }),
							},
						},
						run: ({ input, ctx }) => ({
							type: "success",
							data: { tenantId: ctx.tenant, name: input.body.name },
						}),
					}),
				}).post,
			},
		]);

		const response = await app.request("/users", {
			method: "POST",
			body: JSON.stringify({ tenantId: "tenant_1", name: "Jane" }),
			headers: { "content-type": "application/json" },
		});

		expect(response.status).toBe(201);
		await expect(response.json()).resolves.toEqual({ tenantId: "tenant_1", name: "Jane" });
	});

	it("parses cookie input for middleware", async () => {
		const withSession = createMiddleware({
			input: {
				cookies: z.object({ session: z.string().optional() }),
			},
			provides: {
				session: z.object({ authenticated: z.boolean(), userId: z.string().optional() }),
			},
			run: ({ input, next }) =>
				next({
					session: input.cookies.session
						? { authenticated: true, userId: input.cookies.session }
						: { authenticated: false },
				}),
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/session",
				contract: createRouteRootFactory<{
					"/session": { get: { session: { authenticated: boolean; userId?: string } } };
				}>()("/session")({
					get: createRoute({
						middleware: [withSession],
						responses: {
							success: {
								status: 200,
								schema: z.object({ authenticated: z.boolean(), userId: z.string().optional() }),
							},
						},
						run: ({ ctx }) => ({ type: "success", data: ctx.session }),
					}),
				}).get,
			},
		]);

		const response = await app.request("/session", {
			headers: { cookie: "session=user_1" },
		});

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			authenticated: true,
			userId: "user_1",
		});
	});

	it("decodes cookie values and keeps malformed percent-encoding raw", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/session",
				contract: createRoute({
					input: {
						cookies: z.object({ session: z.string().optional() }),
					},
					responses: {
						success: {
							status: 200,
							schema: z.object({ session: z.string().optional() }),
						},
					},
					run: ({ input }) => ({ type: "success", data: input.cookies }),
				}),
			},
		]);

		const decoded = await app.request("/session", {
			headers: { cookie: "session=hello%20world" },
		});
		expect(decoded.status).toBe(200);
		await expect(decoded.json()).resolves.toEqual({ session: "hello world" });

		const malformed = await app.request("/session", {
			headers: { cookie: "session=%E0%A4%A" },
		});
		expect(malformed.status).toBe(200);
		await expect(malformed.json()).resolves.toEqual({ session: "%E0%A4%A" });
	});

	it("rejects unsupported response accept headers", async () => {
		let runCount = 0;
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: () => {
						runCount += 1;
						return { type: "success", data: { ok: true } };
					},
				}),
			},
		]);

		const response = await app.request("/status", {
			headers: { accept: "text/html" },
		});

		expect(response.status).toBe(406);
		expect(runCount).toBe(0);
	});

	it("rejects json accept headers with zero quality", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: async () => ({ type: "success", data: { ok: true } }),
				}),
			},
		]);

		const response = await app.request("/status", {
			headers: { accept: "application/json;q=0" },
		});

		expect(response.status).toBe(406);
	});

	it("honors a more specific json rejection over accept wildcards", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: async () => ({ type: "success", data: { ok: true } }),
				}),
			},
		]);

		const response = await app.request("/status", {
			headers: { accept: "application/*;q=1, application/json;q=0" },
		});

		expect(response.status).toBe(406);
	});

	it("accepts application/*+json accept headers", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: async () => ({ type: "success", data: { ok: true } }),
				}),
			},
		]);

		const response = await app.request("/status", {
			headers: { accept: "application/problem+json" },
		});

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({ ok: true });
	});

	it("honors a more specific +json rejection over accept wildcards", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: async () => ({ type: "success", data: { ok: true } }),
				}),
			},
		]);

		const response = await app.request("/status", {
			headers: { accept: "application/*;q=1, application/problem+json;q=0" },
		});

		expect(response.status).toBe(406);
	});

	it("rejects duplicate route registrations", () => {
		expect(() =>
			createHonoApp([
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: async () => ({ type: "success", data: { ok: true } }),
					}),
				},
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: async () => ({ type: "success", data: { ok: true } }),
					}),
				},
			]),
		).toThrow("Duplicate route registration: GET /status");
	});

	it("rejects duplicate middleware reject keys at construction", () => {
		const first = createMiddleware({
			rejects: {
				unauthorized: {
					status: 401,
					schema: z.object({ message: z.string() }),
				},
			},
			run: ({ next }) => next(),
		});
		const second = createMiddleware({
			rejects: {
				unauthorized: {
					status: 403,
					schema: z.object({ message: z.string() }),
				},
			},
			run: ({ next }) => next(),
		});

		expect(() =>
			createHonoApp([
				{
					method: "get",
					path: "/me",
					contract: createRoute({
						middleware: [first, second],
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: async () => ({ type: "success", data: { ok: true } }),
					}),
				},
			]),
		).toThrow(
			'Outcome "unauthorized" on GET /me is declared by middleware[0] and by middleware[1]',
		);
	});

	it("returns problem details when createContext returns a non-object", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: async () => ({ type: "success", data: { ok: true } }),
				}),
				createContext: () => "not-an-object" as never,
			},
		]);

		const response = await app.request("/status");

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toMatchObject({
			title: "Invalid handler output",
			status: 500,
		});
	});

	it("returns problem details when createContext returns null", async () => {
		const events: RoutaLogEvent[] = [];
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: async () => ({ type: "success", data: { ok: true } }),
					}),
					createContext: () => null as never,
				},
			],
			{
				logger: createLogger({
					sink: (event) => events.push(event),
				}),
			},
		);

		const response = await app.request("/status");

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toMatchObject({
			title: "Invalid handler output",
			status: 500,
		});
		expect(events.find((event) => event.event === "http.error")?.data).toEqual({
			requestId: response.headers.get("x-request-id"),
			method: "GET",
			route: "/status",
			status: 500,
			code: "contract_violation",
			stage: "context",
		});
	});

	it("returns problem details when response JSON serialization fails", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.any(),
						},
					},
					run: async () => ({ type: "success", data: { value: 1n } }),
				}),
			},
		]);

		const response = await app.request("/status");

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toMatchObject({
			title: "Invalid handler output",
			status: 500,
		});
	});

	it("returns middleware reject when auth guard finds unauthenticated session", async () => {
		const withSession = createMiddleware({
			provides: {
				session: z.object({ authenticated: z.boolean(), userId: z.string().optional() }),
			},
			run: ({ next }) => next({ session: { authenticated: false } }),
		});
		const requireAuth = createMiddleware({
			requires: ["session"],
			provides: {
				auth: z.object({ userId: z.string() }),
			},
			rejects: {
				unauthorized: {
					status: 401,
					schema: z.object({ message: z.string() }),
				},
			},
			run: ({ ctx, next }) => {
				const session = ctx.session as
					| { authenticated?: boolean; userId?: string }
					| null
					| undefined;

				if (!session?.authenticated || !session.userId) {
					return { type: "unauthorized", data: { message: "Authentication required" } };
				}

				return next({ auth: { userId: session.userId } });
			},
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/me",
				contract: createRouteRootFactory<{ "/me": { get: { auth: { userId: string } } } }>()("/me")(
					{
						get: createRoute({
							middleware: [withSession, requireAuth],
							responses: {
								success: {
									status: 200,
									schema: z.object({ id: z.string() }),
								},
							},
							run: ({ ctx }) => ({ type: "success", data: { id: ctx.auth.userId } }),
						}),
					},
				).get,
			},
		]);

		const response = await app.request("/me");

		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({ message: "Authentication required" });
	});

	it("returns middleware reject when auth guard session is null", async () => {
		const withNullSession = createMiddleware({
			provides: {
				session: z.unknown(),
			},
			run: ({ next }) => next({ session: null }),
		});
		const requireAuth = createMiddleware({
			requires: ["session"],
			provides: {
				auth: z.object({ userId: z.string() }),
			},
			rejects: {
				unauthorized: {
					status: 401,
					schema: z.object({ message: z.string() }),
				},
			},
			run: ({ ctx, next }) => {
				const session = ctx.session as
					| { authenticated?: boolean; userId?: string }
					| null
					| undefined;

				if (!session?.authenticated || !session.userId) {
					return { type: "unauthorized", data: { message: "Authentication required" } };
				}

				return next({ auth: { userId: session.userId } });
			},
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/me",
				contract: createRouteRootFactory<{ "/me": { get: { auth: { userId: string } } } }>()("/me")(
					{
						get: createRoute({
							middleware: [withNullSession, requireAuth],
							responses: {
								success: {
									status: 200,
									schema: z.object({ id: z.string() }),
								},
							},
							run: ({ ctx }) => ({ type: "success", data: { id: ctx.auth.userId } }),
						}),
					},
				).get,
			},
		]);

		const response = await app.request("/me");

		expect(response.status).toBe(401);
		await expect(response.json()).resolves.toEqual({ message: "Authentication required" });
	});

	it("rejects requests when middleware required context is missing", async () => {
		const events: RoutaLogEvent[] = [];
		const needsUser = createMiddleware({
			requires: ["user"],
			run: ({ next }) => next(),
		});
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/secure",
					contract: createRoute({
						middleware: [needsUser],
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: () => ({ type: "success", data: { ok: true } }),
					}),
				},
			],
			{
				logger: createLogger({
					sink: (event) => events.push(event),
				}),
			},
		);

		const response = await app.request("/secure");

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toMatchObject({
			title: "Internal Server Error",
			status: 500,
		});
		expect(events.find((event) => event.event === "http.error")?.data).toEqual({
			requestId: response.headers.get("x-request-id"),
			method: "GET",
			route: "/secure",
			status: 500,
			code: "unexpected_failure",
			stage: "middleware",
		});
	});

	it("projects middleware context through declared schemas", async () => {
		const withoutProvides = createMiddleware({
			run: ({ next }) => next({ rootLeak: "discarded" }),
		});
		const projectedProvides = createMiddleware({
			provides: {
				user: z.object({ id: z.string() }),
				role: z.string().transform((value) => value.toUpperCase()),
			},
			run: ({ next }) =>
				next({
					user: { id: "user_1", secret: "discarded" },
					role: "admin",
					undeclared: "discarded",
				} as never),
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/me",
				contract: createRouteRootFactory<{
					"/me": { get: { user: { id: string }; role: string } };
				}>()("/me")({
					get: createRoute({
						middleware: [withoutProvides, projectedProvides],
						responses: {
							success: {
								status: 200,
								schema: z.object({
									id: z.string(),
									role: z.string(),
									hasSecret: z.boolean(),
									hasUndeclared: z.boolean(),
									hasRootLeak: z.boolean(),
								}),
							},
						},
						run: ({ ctx }) => ({
							type: "success",
							data: {
								id: ctx.user.id,
								role: ctx.role,
								hasSecret: "secret" in ctx.user,
								hasUndeclared: "undeclared" in ctx,
								hasRootLeak: "rootLeak" in ctx,
							},
						}),
					}),
				}).get,
			},
		]);

		const response = await app.request("/me");

		expect(response.status).toBe(200);
		await expect(response.json()).resolves.toEqual({
			id: "user_1",
			role: "ADMIN",
			hasSecret: false,
			hasUndeclared: false,
			hasRootLeak: false,
		});
	});

	it("honors strict middleware-provided object schemas", async () => {
		const strictProvides = createMiddleware({
			provides: {
				user: z.object({ id: z.string() }).strict(),
			},
			run: ({ next }) => next({ user: { id: "user_1", secret: "rejected" } } as never),
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/me",
				contract: createRoute({
					middleware: [strictProvides],
					responses: {
						success: { status: 200, schema: z.object({ id: z.string() }) },
					},
					run: ({ ctx }) => ({ type: "success", data: { id: ctx.user.id } }),
				}),
			},
		]);

		const response = await app.request("/me");

		expect(response.status).toBe(500);
		await expect(response.json()).resolves.toMatchObject({
			title: "Invalid handler output",
			status: 500,
		});
	});

	it("validates middleware provides in production and logs safe prefixed issue paths", async () => {
		const events: RoutaLogEvent[] = [];
		const badProvides = createMiddleware({
			provides: {
				user: z.object({ id: z.string() }),
			},
			// @ts-expect-error Exercise runtime validation of invalid middleware output.
			run: ({ next }) => next({ user: { id: 123, secret: "middleware-secret" } }),
		});
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/me",
					contract: createRoute({
						middleware: [badProvides],
						responses: {
							success: {
								status: 200,
								schema: z.object({ id: z.string() }),
							},
						},
						run: ({ ctx }) => ({ type: "success", data: { id: ctx.user.id } }),
					}),
				},
			],
			{
				runtimeMode: "start",
				responseValidation: "development",
				logger: createLogger({ sink: (event) => events.push(event) }),
			},
		);

		const response = await app.request("/me");
		const body = await response.json();

		expect(response.status).toBe(500);
		expect(body).toEqual({
			type: "https://routa-ts.dev/problems/handler-output",
			title: "Invalid handler output",
			status: 500,
		});
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					event: "http.error",
					data: expect.objectContaining({
						issueCount: 1,
						issueCodes: ["invalid_type"],
					}),
				}),
			]),
		);
		expectNoLeak(events, "middleware-secret");
	});

	it("does not partially mutate context when middleware provides validation fails", async () => {
		const initialContext: Record<string, unknown> = { first: "original" };
		const partiallyInvalid = createMiddleware({
			provides: {
				first: z.string(),
				second: z.string(),
			},
			// @ts-expect-error Exercise runtime validation of partially invalid middleware output.
			run: ({ next }) => next({ first: "changed", second: 123 }),
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/context",
				createContext: () => initialContext,
				contract: createRoute({
					middleware: [partiallyInvalid],
					responses: {
						success: { status: 200, schema: z.object({ ok: z.boolean() }) },
					},
					run: () => ({ type: "success", data: { ok: true } }),
				}),
			},
		]);

		const response = await app.request("/context");

		expect(response.status).toBe(500);
		expect(initialContext).toEqual({ first: "original" });
	});

	it("returns 405 for unsupported methods on known paths", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: async () => ({ type: "success", data: { ok: true } }),
				}),
			},
		]);

		const response = await app.request("/status", { method: "POST" });

		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
	});

	it("generates OPTIONS from declared methods", async () => {
		const responseSchema = z.object({ ok: z.boolean() });
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: { success: { status: 200, schema: responseSchema } },
					run: () => ({ type: "success", data: { ok: true } }),
				}),
			},
			{
				method: "put",
				path: "/status",
				contract: createRoute({
					responses: { success: { status: 200, schema: responseSchema } },
					run: () => ({ type: "success", data: { ok: true } }),
				}),
			},
		]);

		const response = await app.request("/status", { method: "OPTIONS" });

		expect(response.status).toBe(204);
		expect(response.headers.get("allow")).toBe("GET, HEAD, OPTIONS, PUT");
		expect(response.headers.get("access-control-allow-methods")).toBeNull();
		await expect(response.text()).resolves.toBe("");
	});

	it("advertises derived methods for CORS preflight without granting an origin", async () => {
		const app = createHonoApp([
			{
				method: "post",
				path: "/users",
				contract: createRoute({
					responses: {
						success: { status: 201, schema: z.object({ id: z.string() }) },
					},
					run: () => ({ type: "success", data: { id: "user_1" } }),
				}),
			},
		]);

		const response = await app.request("/users", {
			method: "OPTIONS",
			headers: {
				origin: "https://app.example.com",
				"access-control-request-method": "POST",
				"access-control-request-headers": "content-type",
			},
		});

		expect(response.status).toBe(204);
		expect(response.headers.get("allow")).toBe("OPTIONS, POST");
		expect(response.headers.get("access-control-allow-methods")).toBe("OPTIONS, POST");
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
		expect(response.headers.get("vary")).toBe(
			"Origin, Access-Control-Request-Method, Access-Control-Request-Headers",
		);
	});

	it("rejects manually declared OPTIONS routes at runtime", () => {
		expect(() =>
			createHonoApp([
				{
					method: "options" as never,
					path: "/status",
					contract: createRoute({
						responses: { success: { status: 204 } },
						run: () => ({ type: "success" }),
					}),
				},
			]),
		).toThrow("OPTIONS /status cannot be declared explicitly");
	});

	it("logs one response-preparation event when a logger is configured", async () => {
		const events: RoutaLogEvent[] = [];
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: () => ({ type: "success", data: { ok: true } }),
					}),
				},
			],
			{
				logger: createLogger({
					sink: (event) => events.push(event),
				}),
			},
		);

		const response = await app.request("/status");

		expect(response.status).toBe(200);
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			level: "info",
			event: "http.response.prepared",
			message: "Response prepared.",
			data: {
				requestId: response.headers.get("x-request-id"),
				method: "GET",
				route: "/status",
				status: 200,
			},
		});
		expect(events[0]?.data?.durationMs).toEqual(expect.any(Number));
	});

	it("provides the configured logger's request logger to route handlers", async () => {
		const events: RoutaLogEvent[] = [];
		let handlerLogger: unknown;
		const logger = createLogger({
			sink: (event) => events.push(event),
		});
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/status",
					contract: createRoute({
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: ({ ctx }) => {
							handlerLogger = ctx.logger;
							ctx.logger.info("status.checked", "Status checked from a handler.");
							return { type: "success", data: { ok: true } };
						},
					}),
					createContext: () => ({ logger: "cannot replace the runtime logger" }),
				},
			],
			{ logger },
		);

		const response = await app.request("/status");

		expect(response.status).toBe(200);
		expect(handlerLogger).not.toBe(logger);
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					level: "info",
					event: "status.checked",
					message: "Status checked from a handler.",
					data: { requestId: response.headers.get("x-request-id") },
				}),
			]),
		);
	});

	it("provides a no-op logger to route handlers when logging is not configured", async () => {
		const app = createHonoApp([
			{
				method: "get",
				path: "/status",
				contract: createRoute({
					responses: {
						success: {
							status: 200,
							schema: z.object({ ok: z.boolean() }),
						},
					},
					run: ({ ctx }) => {
						ctx.logger.info("status.checked", "This event is disabled.");
						return { type: "success", data: { ok: true } };
					},
				}),
			},
		]);

		const response = await app.request("/status");

		expect(response.status).toBe(200);
	});

	it("logs caught internal request errors", async () => {
		const events: RoutaLogEvent[] = [];
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/boom",
					contract: createRoute({
						responses: {
							success: {
								status: 200,
								schema: z.object({ ok: z.boolean() }),
							},
						},
						run: () => {
							throw new Error("boom");
						},
					}),
				},
			],
			{
				logger: createLogger({
					sink: (event) => events.push(event),
				}),
			},
		);

		const response = await app.request("/boom");

		expect(response.status).toBe(500);
		expect(events).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					level: "error",
					event: "http.error",
					message: "Request failed.",
					data: {
						requestId: response.headers.get("x-request-id"),
						method: "GET",
						route: "/boom",
						status: 500,
						code: "unexpected_failure",
						stage: "handler",
					},
				}),
			]),
		);
	});

	it("rejects GET and HEAD route contracts with request bodies", () => {
		for (const method of ["get", "head"] as const) {
			expect(() =>
				createHonoApp([
					{
						method,
						path: "/users",
						contract: createRoute({
							input: {
								body: z.object({ name: z.string() }),
							},
							responses: {
								success: {
									status: 200,
									schema: z.object({ ok: z.boolean() }),
								},
							},
							run: async () => ({ type: "success", data: { ok: true } }),
						}),
					},
				]),
			).toThrow("cannot declare a request body");
		}
	});
});

it.each([{}, { then: 1 }])(
	"rejects late next calls after synchronous rejection %j",
	async (extra) => {
		let late!: () => Promise<unknown>;
		let calls = 0;
		const stop = createMiddleware({
			rejects: { slow: { status: 504 } },
			run: ({ next }) => {
				late = next;
				queueMicrotask(() => void next());
				return { type: "slow", ...extra };
			},
		});
		const app = createHonoApp([
			{
				method: "get",
				path: "/",
				contract: createRoute({
					middleware: [stop],
					responses: { ok: { status: 204 } },
					run: () => {
						calls++;
						return { type: "ok" };
					},
				}),
			},
		]);
		expect((await app.request("/")).status).toBe(504);
		void late();
		await expect(late()).rejects.toThrow("after middleware settled");
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(calls).toBe(0);
	},
);
