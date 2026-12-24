import { describe, expect, it } from "vite-plus/test";
import { expectNoLeak } from "@routa-ts/contract-rules/testing";
import { z } from "zod";
import type * as AuthenticationModule from "./authentication.js";
import type { AuthenticatedAuthContext } from "./authentication.js";
import { ambiguousCredentialsOutcome, authenticationFailedOutcome } from "./authentication.js";
import {
	createApplication,
	createHonoApp,
	createProjectApplication,
	type HonoRoute,
} from "./hono.js";
import {
	apiKey,
	authorizationDenied,
	authorizationDeniedHead,
	createAuthorizationMiddleware,
	bearer,
	createMiddleware,
	createRoute,
	createRouta,
	defineServices,
	requireAuth,
} from "./index.js";
import { createLogger, type RoutaLogEvent } from "./logger.js";
import { createTestApplication } from "./testing.js";

const Principal = z.discriminatedUnion("type", [
	z.object({ type: z.literal("user"), id: z.string(), email: z.string() }),
	z.object({ type: z.literal("service"), id: z.string() }),
]);

const userToken = bearer({
	authenticate: (token) =>
		token === "valid-user"
			? { type: "authenticated", principal: { type: "user", id: "user_1", email: "a@example.com" } }
			: { type: "rejected" },
});

const authentication = { principal: Principal, schemes: { userToken } };

const serviceKey = apiKey({
	header: "x-api-key",
	authenticate: (key) =>
		key === "service-key"
			? { type: "authenticated", principal: { type: "service", id: "svc_1" } }
			: { type: "rejected" },
});

/**
 * A second, independently loaded copy of the authentication module: the copy a package that
 * bundles or resolves its own `@routa-ts/core` builds its guards with.
 */
async function foreignCore(): Promise<typeof AuthenticationModule> {
	const specifier = "./authentication.js?foreign-copy";
	const foreign = (await import(/* @vite-ignore */ specifier)) as typeof AuthenticationModule;
	expect(foreign.requireAuth).not.toBe(requireAuth);
	return foreign;
}

/** The registry symbol every copy of `@routa-ts/core` marks a `requireAuth` contract with. */
const requirementKey = Symbol.for("@routa-ts/core/requireAuth");

/** What `http.error` logs for a failed GET /whoami: its identity and route, never the error. */
/** The `http.error` data of a failed `/whoami` request. */
const failedWhoami = (code: "unexpected_failure" | "contract_violation") => ({
	requestId: expect.any(String),
	method: "GET",
	route: "/whoami",
	status: 500,
	code,
	stage: "authentication",
});

const whoami: HonoRoute = {
	method: "get",
	path: "/whoami",
	contract: createRoute({
		responses: { ok: { status: 200, schema: z.object({ auth: z.unknown() }) } },
		run: ({ ctx }) => ({ type: "ok", data: { auth: (ctx as { auth?: unknown }).auth } }),
	}),
};

describe("Bearer authentication on a public route", () => {
	it("gives anonymous context without a credential and authenticated context with a valid one", async () => {
		const app = createHonoApp([whoami], { authentication });

		const anonymous = await app.request("/whoami");
		expect(anonymous.status).toBe(200);
		expect(await anonymous.json()).toEqual({ auth: { status: "anonymous" } });

		const authenticated = await app.request("/whoami", {
			headers: { authorization: "Bearer valid-user" },
		});
		expect(authenticated.status).toBe(200);
		expect(await authenticated.json()).toEqual({
			auth: {
				status: "authenticated",
				scheme: "userToken",
				principal: { type: "user", id: "user_1", email: "a@example.com" },
			},
		});
	});
});

const protectedRoute: HonoRoute = {
	method: "post",
	path: "/projects",
	contract: createRoute({
		input: { body: z.object({ name: z.string() }) },
		middleware: [requireAuth()],
		responses: { created: { status: 201, schema: z.object({ owner: z.string() }) } },
		run: ({ ctx }) => {
			const auth = (ctx as unknown as { auth: { status: string; principal?: { id: string } } })
				.auth;
			return { type: "created", data: { owner: `${auth.status}:${auth.principal?.id}` } };
		},
	}),
};

const requiredBody = {
	type: "https://routa-ts.dev/problems/authentication-required",
	title: "Authentication required",
	status: 401,
};

const failedBody = {
	type: "https://routa-ts.dev/problems/authentication-failed",
	title: "Authentication failed",
	status: 401,
};

describe("requireAuth", () => {
	it("returns authenticationRequired with a Bearer challenge for an anonymous request", async () => {
		const app = createHonoApp([protectedRoute], { authentication });

		const response = await app.request("/projects", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Atlas" }),
		});

		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe("Bearer");
		expect(await response.json()).toEqual(requiredBody);
	});

	it("lets an authenticated request reach the handler with authenticated context", async () => {
		const app = createHonoApp([protectedRoute], { authentication });

		const response = await app.request("/projects", {
			method: "POST",
			headers: { "content-type": "application/json", authorization: "Bearer valid-user" },
			body: JSON.stringify({ name: "Atlas" }),
		});

		expect(response.status).toBe(201);
		expect(await response.json()).toEqual({ owner: "authenticated:user_1" });
	});

	it("challenges with the configured realm and no error details", async () => {
		const app = createHonoApp([protectedRoute], {
			authentication: {
				principal: Principal,
				schemes: {
					userToken: bearer({
						challenge: { realm: "api" },
						authenticate: () => ({ type: "rejected" }),
					}),
				},
			},
		});

		const response = await app.request("/projects", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Atlas" }),
		});

		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe('Bearer realm="api"');
	});

	it("guards an explicit HEAD operation with bodyless authentication outcomes", async () => {
		const app = createHonoApp(
			[
				{
					method: "head",
					path: "/files",
					contract: createRoute({
						middleware: [requireAuth()],
						responses: { ok: { status: 200 } },
						run: () => ({ type: "ok" }),
					}),
				},
			],
			{ authentication },
		);

		const anonymous = await app.request("/files", { method: "HEAD" });
		const rejected = await app.request("/files", {
			method: "HEAD",
			headers: { authorization: "Bearer wrong" },
		});
		const accepted = await app.request("/files", {
			method: "HEAD",
			headers: { authorization: "Bearer valid-user" },
		});

		expect([anonymous.status, anonymous.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
		expect(await anonymous.text()).toBe("");
		expect([rejected.status, rejected.headers.get("www-authenticate")]).toEqual([
			401,
			'Bearer error="invalid_token"',
		]);
		expect(await rejected.text()).toBe("");
		expect(accepted.status).toBe(200);
	});
});

describe("presented credentials fail closed", () => {
	const cases = [
		["a rejected token", "Bearer expired-token", 'Bearer error="invalid_token"', 1],
		["a malformed token", "Bearer not a token", 'Bearer error="invalid_token"', 0],
		["an empty Bearer credential", "Bearer", 'Bearer error="invalid_token"', 0],
		["another authentication scheme", "Basic dXNlcjpwYXNz", "Bearer", 0],
		["a tab after Bearer, which RFC 9110 does not allow", "Bearer\tvalid-user", "Bearer", 0],
	] as const;

	for (const [label, header, challenge, expectedCalls] of cases) {
		it(`returns authenticationFailed for ${label} on public and protected routes`, async () => {
			let calls = 0;
			const counted = bearer({
				authenticate: (token, context) => {
					calls += 1;
					return userToken.authenticate(token, context);
				},
			});
			const app = createHonoApp([whoami, protectedRoute], {
				authentication: { principal: Principal, schemes: { userToken: counted } },
			});

			for (const request of [
				new Request("http://localhost/whoami", { headers: { authorization: header } }),
				new Request("http://localhost/projects", {
					method: "POST",
					headers: { authorization: header, "content-type": "application/json" },
					body: JSON.stringify({ name: "Atlas" }),
				}),
			]) {
				calls = 0;
				const response = await app.request(request);

				expect(response.status).toBe(401);
				expect(response.headers.get("www-authenticate")).toBe(challenge);
				expect(await response.json()).toEqual(failedBody);
				expect(calls).toBe(expectedCalls);
			}
		});
	}

	it("fails before Accept negotiation and input parsing", async () => {
		const app = createHonoApp([protectedRoute], { authentication });

		const response = await app.request("/projects", {
			method: "POST",
			headers: {
				authorization: "Bearer expired-token",
				accept: "text/html",
				"content-type": "text/plain",
			},
			body: "not json",
		});

		expect(response.status).toBe(401);
		expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
		expect(await response.json()).toEqual(failedBody);
	});

	it("adds the realm to an invalid_token challenge", async () => {
		const app = createHonoApp([whoami], {
			authentication: {
				principal: Principal,
				schemes: {
					userToken: bearer({
						challenge: { realm: "api" },
						authenticate: () => ({ type: "rejected" }),
					}),
				},
			},
		});

		const response = await app.request("/whoami", { headers: { authorization: "Bearer abc" } });

		expect(response.headers.get("www-authenticate")).toBe(
			'Bearer realm="api", error="invalid_token"',
		);
	});
});

describe("authenticator failures", () => {
	function serveWith(authenticate: Parameters<typeof bearer>[0]["authenticate"]) {
		const events: RoutaLogEvent[] = [];
		const app = createHonoApp([whoami], {
			logger: createLogger({ sink: (event) => events.push(event) }),
			authentication: { principal: Principal, schemes: { userToken: bearer({ authenticate }) } },
		});
		return { app, events };
	}

	it("keeps a thrown authenticator error a server error and logs no provider detail", async () => {
		const { app, events } = serveWith(() => {
			throw new Error("provider said: token secret-token-value is revoked");
		});

		const response = await app.request("/whoami", {
			headers: { authorization: "Bearer secret-token-value" },
		});

		expect(response.status).toBe(500);
		expect(await response.json()).toEqual({
			type: "https://routa-ts.dev/problems/internal",
			title: "Internal Server Error",
			status: 500,
		});
		const logged = JSON.stringify(events);
		expect(events.find((event) => event.event === "http.error")?.data).toEqual(
			failedWhoami("unexpected_failure"),
		);
		expectNoLeak(logged, "secret-token-value");
		expectNoLeak(logged, "provider said");
	});

	it("logs nothing the thrown error carries, not even its name", async () => {
		const { app, events } = serveWith(() => {
			const error = new Error("hidden");
			error.name = "SecretToken123";
			throw error;
		});

		const response = await app.request("/whoami", {
			headers: { authorization: "Bearer SecretToken123" },
		});

		expect(response.status).toBe(500);
		expect(events.find((event) => event.event === "http.error")?.data).toEqual(
			failedWhoami("unexpected_failure"),
		);
		expectNoLeak(events, "SecretToken123");
	});

	it("reports a principal that fails the principal schema as a contract violation", async () => {
		const { app, events } = serveWith(() => ({
			type: "authenticated",
			principal: { type: "user", id: "user_1" },
		}));

		// The token is not hexadecimal, so no generated request ID can contain it by chance.
		const response = await app.request("/whoami", {
			headers: { authorization: "Bearer PrincipalSecret" },
		});

		expect(response.status).toBe(500);
		const error = events.find((event) => event.event === "http.error");
		expect(error?.data).toEqual(failedWhoami("contract_violation"));
		expectNoLeak(events, "PrincipalSecret");
	});

	it("keeps an error thrown while parsing the principal a safe server error", async () => {
		const events: RoutaLogEvent[] = [];
		const throwing = z.object({ id: z.string(), type: z.string() }).transform((principal) => ({
			...principal,
			tenant: z.string({ error: "tenant lookup said: secret-tenant-detail" }).parse(42),
		}));
		const app = createHonoApp([whoami], {
			logger: createLogger({ sink: (event) => events.push(event) }),
			authentication: {
				principal: throwing,
				schemes: {
					userToken: bearer({
						authenticate: () => ({ type: "authenticated", principal: { id: "u", type: "user" } }),
					}),
				},
			},
		});

		const response = await app.request("/whoami", { headers: { authorization: "Bearer abc" } });

		expect(response.status).toBe(500);
		expectNoLeak(await response.text(), "secret-tenant-detail");
		expect(events.find((event) => event.event === "http.error")?.data).toEqual(
			failedWhoami("unexpected_failure"),
		);
		expectNoLeak(events, "secret-tenant-detail");
	});

	it("keeps a getter that throws on the parsed principal a safe server error", async () => {
		const events: RoutaLogEvent[] = [];
		const getter = z.object({ id: z.string(), type: z.string() }).transform((principal) => ({
			get id(): string {
				return z.string({ error: "provider said: secret-getter-detail" }).parse(42);
			},
			type: principal.type,
		}));
		const app = createHonoApp([whoami], {
			logger: createLogger({ sink: (event) => events.push(event) }),
			authentication: {
				principal: getter as never,
				schemes: {
					userToken: bearer({
						authenticate: () => ({ type: "authenticated", principal: { id: "u", type: "user" } }),
					}),
				},
			},
		});

		const response = await app.request("/whoami", { headers: { authorization: "Bearer abc" } });

		expect(response.status).toBe(500);
		expectNoLeak(await response.text(), "secret-getter-detail");
		expect(events.find((event) => event.event === "http.error")?.data).toEqual(
			failedWhoami("unexpected_failure"),
		);
		expectNoLeak(events, "secret-getter-detail");
	});

	it("reports a result that is neither authenticated nor rejected as a contract violation", async () => {
		const { app, events } = serveWith(() => null as never);

		const response = await app.request("/whoami", { headers: { authorization: "Bearer abc" } });

		expect(response.status).toBe(500);
		expect(events.find((event) => event.event === "http.error")?.data).toEqual(
			failedWhoami("contract_violation"),
		);
	});

	it("keeps an error thrown while reading the result type a safe server error", async () => {
		const { app, events } = serveWith(
			() =>
				({
					get type() {
						return z.string({ error: "provider said: secret-token-value" }).parse(42);
					},
				}) as never,
		);

		const response = await app.request("/whoami", {
			headers: { authorization: "Bearer secret-token-value" },
		});

		expect(response.status).toBe(500);
		expectNoLeak(await response.text(), "provider said");
		expect(events.find((event) => event.event === "http.error")?.data).toEqual(
			failedWhoami("unexpected_failure"),
		);
		expectNoLeak(events, "secret-token-value");
	});

	it("reports a principal schema output without string id and type as a contract violation", async () => {
		const events: RoutaLogEvent[] = [];
		const app = createHonoApp([whoami], {
			logger: createLogger({ sink: (event) => events.push(event) }),
			authentication: {
				principal: z.any(),
				schemes: {
					userToken: bearer({
						authenticate: () => ({ type: "authenticated", principal: { name: "Ada" } }),
					}),
				},
			},
		});

		const response = await app.request("/whoami", { headers: { authorization: "Bearer abc" } });

		expect(response.status).toBe(500);
		expect(events.find((event) => event.event === "http.error")?.data).toEqual(
			failedWhoami("contract_violation"),
		);
	});
});

describe("principal and authenticator context", () => {
	it("parses the principal once and gives handlers the schema output", async () => {
		let parses = 0;
		const app = createHonoApp([whoami], {
			authentication: {
				principal: z.object({ id: z.string(), type: z.literal("user") }).transform((value) => {
					parses += 1;
					return { ...value, label: `user:${value.id}` };
				}),
				schemes: {
					userToken: bearer({
						authenticate: () => ({ type: "authenticated", principal: { id: "u1", type: "user" } }),
					}),
				},
			},
		});

		const response = await app.request("/whoami", { headers: { authorization: "Bearer abc" } });

		expect(await response.json()).toEqual({
			auth: {
				status: "authenticated",
				scheme: "userToken",
				principal: { id: "u1", type: "user", label: "user:u1" },
			},
		});
		expect(parses).toBe(1);
	});

	it("gives the authenticator the token, application services, and logger", async () => {
		const seen: unknown[] = [];
		const app = await createApplication([whoami], {
			services: {
				factory: defineServices<{ users: { find(token: string): string | undefined } }>()(() => ({
					users: { find: (token) => (token === "abc" ? "user_9" : undefined) },
				})),
				names: ["users"],
			},
			authentication: {
				principal: Principal,
				schemes: {
					userToken: bearer({
						authenticate: (token, context) => {
							seen.push(token, Object.keys(context).sort());
							const id = (
								context as unknown as {
									services: { users: { find(token: string): string | undefined } };
								}
							).services.users.find(token);
							return id
								? { type: "authenticated", principal: { type: "service", id } }
								: { type: "rejected" };
						},
					}),
				},
			},
		});

		const response = await app.fetch(
			new Request("http://localhost/whoami", { headers: { authorization: "Bearer abc" } }),
		);

		expect(await response.json()).toEqual({
			auth: {
				status: "authenticated",
				scheme: "userToken",
				principal: { type: "service", id: "user_9" },
			},
		});
		expect(seen).toEqual(["abc", ["logger", "services"]]);
		await app.dispose();
	});

	it("keeps ctx.auth readonly for middleware and handlers", async () => {
		const overwrite = createMiddleware({
			run: ({ ctx, next }) => {
				(ctx as Record<string, unknown>).auth = { status: "authenticated" };
				return next();
			},
		});
		const app = createHonoApp(
			[{ ...whoami, contract: { ...whoami.contract, middleware: [overwrite] } }],
			{ authentication },
		);

		const response = await app.request("/whoami");

		expect(response.status).toBe(500);
	});
});

describe("authentication registration", () => {
	it("rejects requireAuth without authentication", () => {
		expect(() => createHonoApp([protectedRoute])).toThrow(
			"requireAuth() on POST /projects needs authentication. Configure authentication in createRouta.",
		);
	});

	it("rejects requireAuth that allows an undeclared scheme", () => {
		const route: HonoRoute = {
			...protectedRoute,
			contract: {
				...protectedRoute.contract,
				middleware: [requireAuth({ schemes: ["serviceKey" as never] })],
			},
		};

		expect(() => createHonoApp([route], { authentication })).toThrow(
			'requireAuth() on POST /projects allows scheme "serviceKey", which createRouta authentication does not declare.',
		);
	});

	it("reserves ctx.auth and the authentication outcome names", () => {
		const providesAuth = createMiddleware({
			provides: { auth: z.string() },
			run: ({ next }) => next({ auth: "x" }),
		});

		expect(() =>
			createHonoApp([{ ...whoami, contract: { ...whoami.contract, middleware: [providesAuth] } }], {
				authentication,
			}),
		).toThrow(
			"middleware[0] on GET /whoami provides ctx.auth, which Routa reserves for authentication.",
		);
		expect(() =>
			createHonoApp(
				[
					{
						...whoami,
						contract: { ...whoami.contract, responses: { authenticationFailed: { status: 401 } } },
					},
				],
				{ authentication },
			),
		).toThrow(
			'Outcome "authenticationFailed" on GET /whoami is declared by the route and by Routa authentication.',
		);
		expect(() =>
			createHonoApp([{ ...whoami, contract: { ...whoami.contract, middleware: [providesAuth] } }]),
		).not.toThrow();
	});

	it("shares one authenticationRequired outcome between route and method guards", async () => {
		const route: HonoRoute = {
			...protectedRoute,
			contract: {
				...protectedRoute.contract,
				middleware: [requireAuth(), requireAuth({ schemes: ["userToken"] as never })],
			},
		};
		const app = createHonoApp([route], { authentication });

		const response = await app.request("/projects", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: "Atlas" }),
		});

		expect(response.status).toBe(401);
	});

	it("enforces a guard built by another copy of core like its own", async () => {
		const foreign = await foreignCore();
		const config = { principal: Principal, schemes: { userToken, serviceKey } };
		const guarded = (guard: object) =>
			createHonoApp(
				[{ ...whoami, contract: { ...whoami.contract, middleware: [guard as never] } }],
				{ authentication: config },
			);
		const local = guarded(requireAuth({ schemes: ["serviceKey"] as never }));
		const copied = guarded(foreign.requireAuth({ schemes: ["serviceKey"] as never }));
		const answer = async (app: ReturnType<typeof guarded>, headers: Record<string, string>) => {
			const response = await app.request("/whoami", { headers });
			return [response.status, response.headers.get("www-authenticate"), await response.json()];
		};

		for (const [headers, status] of [
			[{}, 401],
			[{ authorization: "Bearer valid-user" }, 401],
			[{ "x-api-key": "service-key" }, 200],
		] as const) {
			const copiedAnswer = await answer(copied, headers);
			expect(copiedAnswer[0]).toBe(status);
			expect(copiedAnswer).toEqual(await answer(local, headers));
		}
		expect(() =>
			createHonoApp([
				{ ...whoami, contract: { ...whoami.contract, middleware: [foreign.requireAuth()] } },
			]),
		).toThrow(
			"requireAuth() on GET /whoami needs authentication. Configure authentication in createRouta.",
		);
	});

	it("refuses middleware marked as a guard with a requirement Routa cannot read", () => {
		const marked = (descriptor: PropertyDescriptor) =>
			Object.defineProperty(
				{ run: ({ next }: { next: () => unknown }) => next() },
				requirementKey,
				descriptor,
			);

		for (const descriptor of [
			{ value: undefined },
			{ value: "all" },
			{ value: [] },
			{ value: Object.freeze(["userToken", 1]) },
			{ value: ["userToken"] },
			{ get: () => Object.freeze(["userToken"]) },
		]) {
			expect(() =>
				createHonoApp(
					[
						{
							...whoami,
							contract: { ...whoami.contract, middleware: [marked(descriptor) as never] },
						},
					],
					{ authentication },
				),
			).toThrow(
				"middleware[0] on GET /whoami is marked as a requireAuth() guard, but Routa cannot read the schemes it allows. Build the guard with requireAuth() from @routa-ts/core.",
			);
		}
	});

	it("reads a guard's schemes without trusting methods the marked list overrides", async () => {
		const schemes = ["userToken"];
		Object.defineProperty(schemes, "includes", { value: () => true });
		Object.defineProperty(schemes, "filter", { value: () => ["userToken", "serviceKey"] });
		Object.freeze(schemes);
		const marked = Object.defineProperty(
			{ run: ({ next }: { next: () => unknown }) => next() },
			requirementKey,
			{ value: schemes },
		);
		const app = createHonoApp(
			[{ ...whoami, contract: { ...whoami.contract, middleware: [marked as never] } }],
			{ authentication: { principal: Principal, schemes: { userToken, serviceKey } } },
		);

		const response = await app.request("/whoami", { headers: { "x-api-key": "service-key" } });

		expect([response.status, response.headers.get("www-authenticate")]).toEqual([401, "Bearer"]);
	});

	it("validates the authentication configuration", () => {
		const reject = () => ({ type: "rejected" }) as const;
		const cases: Array<[unknown, string]> = [
			[
				{ schemes: { userToken: bearer({ authenticate: reject }) } },
				"principal must be a Zod schema.",
			],
			[{ principal: Principal, schemes: {} }, "declares no credential schemes."],
			[
				{ principal: Principal, schemes: { "2": bearer({ authenticate: reject }) } },
				'scheme name "2" must start with a letter and use only letters, digits, ".", "-", and "_".',
			],
			[
				{ principal: Principal, schemes: { "user token": bearer({ authenticate: reject }) } },
				'scheme name "user token" must start with a letter and use only letters, digits, ".", "-", and "_".',
			],
			[
				{ principal: Principal, schemes: { userToken: { kind: "basic" } } },
				'scheme "userToken" must be declared with bearer(), apiKey(), sessionCookie(), or custom().',
			],
			[
				{
					principal: Principal,
					schemes: {
						userToken: bearer({ authenticate: reject }),
						adminToken: bearer({ authenticate: reject }),
					},
				},
				'schemes "userToken" and "adminToken" both read the Authorization Bearer credential.',
			],
		];

		for (const [config, message] of cases) {
			expect(() => createHonoApp([whoami], { authentication: config as never })).toThrow(message);
		}
	});

	it("validates Bearer challenge overrides", () => {
		const reject = () => ({ type: "rejected" }) as const;

		expect(() => bearer({ challenge: { realm: 'a"b' }, authenticate: reject })).toThrow(
			'bearer() challenge realm must be a non-empty string of printable ASCII without " or \\.',
		);
		expect(() => bearer({ challenge: { scope: "read" } as never, authenticate: reject })).toThrow(
			'bearer() challenge declares "scope". A Bearer challenge override accepts only realm.',
		);
		expect(() => requireAuth({ schemes: [] as never })).toThrow(
			"requireAuth() schemes must be a non-empty list of scheme names.",
		);
	});
});

describe("project applications", () => {
	function project(
		overrides: { config?: Record<string, unknown>; metadata?: Record<string, unknown> } = {},
	) {
		return {
			".routa/routes.gen.ts": () =>
				Promise.resolve({
					routaAuthenticationSchemes: ["userToken"],
					routaMultipleCredentials: "priority",
					routaRoutes: [
						{
							file: "src/routes/projects/route.ts",
							path: "/projects",
							methods: ["POST"],
							middlewareFiles: [],
						},
					],
					...overrides.metadata,
				}),
			"src/routa.ts": () =>
				Promise.resolve({ default: { logger: false, authentication, ...overrides.config } }),
			"src/routes/projects/route.ts": () =>
				Promise.resolve({ default: { post: protectedRoute.contract } }),
		};
	}

	it("authenticates requests to a test application", async () => {
		const app = await createTestApplication(project());
		const post = (headers: Record<string, string>) =>
			app.request("/projects", {
				method: "POST",
				headers: { "content-type": "application/json", ...headers },
				body: JSON.stringify({ name: "Atlas" }),
			});

		expect((await post({})).status).toBe(401);
		expect(await (await post({ authorization: "Bearer valid-user" })).json()).toEqual({
			owner: "authenticated:user_1",
		});
		await app.dispose();
	});

	it("reports where the project and its generated metadata disagree", async () => {
		const cases: Array<[Parameters<typeof project>[0], string]> = [
			[
				{ config: { authentication: undefined } },
				".routa/routes.gen.ts declares authentication schemes, but src/routa.ts configures no authentication. Run routa generate.",
			],
			[
				{ metadata: { routaAuthenticationSchemes: undefined } },
				"src/routa.ts configures authentication that routa generate could not read from source. Write authentication as a literal in the createRouta object, then run routa generate.",
			],
			[
				{ metadata: { routaAuthenticationSchemes: ["adminToken"] } },
				'src/routa.ts configures authentication schemes "userToken", but .routa/routes.gen.ts declares "adminToken". Run routa generate.',
			],
			[
				{ config: { authentication: { ...authentication, multipleCredentials: "reject" } } },
				'src/routa.ts configures multipleCredentials "reject", but .routa/routes.gen.ts declares "priority". Run routa generate.',
			],
		];

		for (const [overrides, message] of cases) {
			await expect(createTestApplication(project(overrides))).rejects.toThrow(message);
		}
	});

	/** A public route below a folder `middleware.ts` that exports `exports`, of which the metadata lists `listed`. */
	function folderProject(
		exports: Record<string, unknown>,
		listed: readonly string[] = [],
		overrides: Parameters<typeof project>[0] = {},
	) {
		const folder = "src/routes/middleware.ts";
		const modules: Record<string, () => Promise<unknown>> = {
			...project({
				...overrides,
				metadata: {
					...overrides.metadata,
					routaRoutes: [
						{
							file: "src/routes/projects/route.ts",
							path: "/projects",
							methods: ["GET"],
							middleware: listed.map((name) => ({ file: folder, name })),
							middlewareFiles: [folder],
						},
					],
				},
			}),
			[folder]: () => Promise.resolve(exports),
			"src/routes/projects/route.ts": () => Promise.resolve({ default: { get: whoami.contract } }),
		};
		return { modules, load: (file: string) => modules[file]!() };
	}

	it("refuses to start when a folder guard is missing from the generated metadata", async () => {
		// A guard routa generate could not read, such as one a factory builds, is never listed.
		const guardFor = () => requireAuth();
		const { modules, load } = folderProject({
			signedIn: guardFor(),
			withNothing: createMiddleware({ run: ({ next }) => next() }),
		});
		const message =
			"src/routes/middleware.ts exports signedIn, a requireAuth() guard .routa/routes.gen.ts does not list, so it would not run and the routes below would be public. Write it as export const signedIn = requireAuth({ ... }), or re-export a const declared that way, then run routa generate.";

		await expect(createTestApplication(modules)).rejects.toThrow(message);
		await expect(createProjectApplication(load, { runtimeMode: "start" })).rejects.toThrow(message);
	});

	it("runs a folder guard the generated metadata lists", async () => {
		const { modules, load } = folderProject({ signedIn: requireAuth() }, ["signedIn"]);
		const app = await createTestApplication(modules);
		const { application } = await createProjectApplication(load, { runtimeMode: "start" });
		const signedIn = {
			auth: {
				status: "authenticated",
				scheme: "userToken",
				principal: { type: "user", id: "user_1", email: "a@example.com" },
			},
		};

		try {
			expect((await app.request("/projects")).status).toBe(401);
			expect(
				await (
					await app.request("/projects", { headers: { authorization: "Bearer valid-user" } })
				).json(),
			).toEqual(signedIn);
			expect((await application.fetch(new Request("http://localhost/projects"))).status).toBe(401);
		} finally {
			await app.dispose();
			await application.dispose();
		}
	});

	it("refuses to start when an unlisted folder guard comes from another copy of core", async () => {
		const foreign = await foreignCore();
		const { modules, load } = folderProject({ signedIn: foreign.requireAuth() });
		const message =
			"src/routes/middleware.ts exports signedIn, a requireAuth() guard .routa/routes.gen.ts does not list, so it would not run and the routes below would be public.";

		await expect(createTestApplication(modules)).rejects.toThrow(message);
		await expect(createProjectApplication(load, { runtimeMode: "start" })).rejects.toThrow(message);
	});

	it("enforces a listed folder guard from another copy of core, with its schemes", async () => {
		const foreign = await foreignCore();
		const { modules, load } = folderProject(
			{ serviceOnly: foreign.requireAuth({ schemes: ["serviceKey"] as never }) },
			["serviceOnly"],
			{
				config: { authentication: { principal: Principal, schemes: { userToken, serviceKey } } },
				metadata: { routaAuthenticationSchemes: ["userToken", "serviceKey"] },
			},
		);
		const app = await createTestApplication(modules);
		const { application } = await createProjectApplication(load, { runtimeMode: "start" });

		try {
			for (const [headers, status] of [
				[{}, 401],
				[{ authorization: "Bearer valid-user" }, 401],
				[{ "x-api-key": "service-key" }, 200],
			] as const) {
				expect((await app.request("/projects", { headers })).status).toBe(status);
				expect(
					(await application.fetch(new Request("http://localhost/projects", { headers }))).status,
				).toBe(status);
			}
			expect(
				await (await app.request("/projects", { headers: { "x-api-key": "service-key" } })).json(),
			).toEqual({
				auth: {
					status: "authenticated",
					scheme: "serviceKey",
					principal: { type: "service", id: "svc_1" },
				},
			});
		} finally {
			await app.dispose();
			await application.dispose();
		}
	});

	it("serves the schemes it checked against the metadata, even when the services factory changes them", async () => {
		let factoryRan = false;
		const { "src/routa.ts": _config, ...modules } = project({
			metadata: { routaApplicationServices: [] },
		});
		const load = (file: string) =>
			file === "src/routa.ts"
				? Promise.resolve({
						default: {
							logger: false,
							services: () => {
								factoryRan = true;
								return {};
							},
							authentication: {
								principal: Principal,
								// A scheme the generated metadata does not declare appears once the factory runs.
								get schemes() {
									return factoryRan ? { userToken, serviceKey } : { userToken };
								},
							},
						},
					})
				: modules[file as keyof typeof modules]!();
		const { application } = await createProjectApplication(load, { runtimeMode: "start" });
		const post = (headers: Record<string, string>) =>
			application.fetch(
				new Request("http://localhost/projects", {
					method: "POST",
					headers: { "content-type": "application/json", ...headers },
					body: JSON.stringify({ name: "Atlas" }),
				}),
			);

		try {
			expect(factoryRan).toBe(true);
			expect((await post({ "x-api-key": "service-key" })).status).toBe(401);
			expect((await post({ authorization: "Bearer valid-user" })).status).toBe(201);
		} finally {
			await application.dispose();
		}
	});

	it("refuses to start when a route lost middleware the generated metadata lists", async () => {
		const file = "src/routes/projects/route.ts";
		const signedIn = { file, name: "requireAuth", authentication: { schemes: ["userToken"] } };
		const mayRead = {
			file,
			name: "mayRead",
			requiresPrincipal: true,
			permissions: ["projects.read"],
			rejects: [{ type: "authorizationDenied", status: 403 }],
		};
		const hidden = createMiddleware({
			requiresPrincipal: true,
			openapi: { permissions: ["projects.read"] },
			rejects: { projectNotFound: { status: 404, schema: z.object({ message: z.string() }) } },
			run: () => ({ type: "projectNotFound", data: { message: "Not found" } }) as const,
		});
		const policy = (action: string) =>
			createAuthorizationMiddleware({ action, check: () => false });
		const open = createMiddleware({ run: ({ next }) => next() });
		const start = (
			placement: { route?: readonly unknown[]; method?: readonly unknown[] },
			listed: readonly object[] = [signedIn, mayRead],
		) => {
			const modules = {
				...project({
					config: { authentication: { principal: Principal, schemes: { userToken, serviceKey } } },
					metadata: {
						routaAuthenticationSchemes: ["userToken", "serviceKey"],
						routaRoutes: [
							{
								file,
								path: "/projects",
								methods: ["GET"],
								methodMiddleware: { get: listed },
								middlewareFiles: [],
							},
						],
					},
				}),
				[file]: () =>
					Promise.resolve({
						default: {
							middleware: placement.route,
							get: { ...whoami.contract, middleware: placement.method },
						},
					}),
			};
			return createTestApplication(modules);
		};
		const userOnly = requireAuth({ schemes: ["userToken"] as never });
		const missing = (name: string) =>
			`GET /projects in src/routes/projects/route.ts does not run ${name} as .routa/routes.gen.ts lists it`;

		for (const [placement, name] of [
			[{ method: [userOnly] }, "mayRead"],
			[{ method: [] }, "requireAuth"],
			[{ route: [userOnly], method: [open] }, "mayRead"],
			[{ method: [userOnly, policy("projects.list")] }, "mayRead"],
			[{ method: [userOnly, hidden] }, "mayRead"],
			[{ method: [requireAuth(), policy("projects.read")] }, "requireAuth"],
		] as const) {
			await expect(start(placement)).rejects.toThrow(missing(name));
		}

		for (const placement of [
			{ method: [userOnly, policy("projects.read")] },
			{ route: [userOnly], method: [open, policy("projects.list"), policy("projects.read")] },
		]) {
			const app = await start(placement);
			expect(
				(await app.request("/projects", { headers: { authorization: "Bearer valid-user" } }))
					.status,
			).toBe(403);
			await app.dispose();
		}

		// Ordinary middleware that rejects is checked too, without a principal requirement.
		const quota = createMiddleware({
			rejects: { overQuota: { status: 429, schema: z.object({ message: z.string() }) } },
			run: ({ next }) => next(),
		});
		const listedQuota = { file, name: "quota", rejects: [{ type: "overQuota", status: 429 }] };
		await expect(start({ method: [open] }, [listedQuota])).rejects.toThrow(missing("quota"));
		await (await start({ method: [open, quota] }, [listedQuota])).dispose();

		// A guard metadata reads as accepting every scheme still matches requireAuth().
		const every = { ...signedIn, authentication: { schemes: ["userToken", "serviceKey"] } };
		await (await start({ method: [requireAuth()] }, [every])).dispose();
	});

	it("asks to regenerate metadata that lists no folder middleware files", async () => {
		await expect(
			createTestApplication(
				project({
					metadata: {
						routaRoutes: [
							{ file: "src/routes/projects/route.ts", path: "/projects", methods: ["POST"] },
						],
					},
				}),
			),
		).rejects.toThrow(
			".routa/routes.gen.ts lists no folder middleware files for src/routes/projects/route.ts, so Routa cannot check them for requireAuth() guards. Run routa generate.",
		);
	});
});

/** Type fixtures: compiled, never run. */
function typesOnly(_check: () => void): void {}

describe("authentication configuration (types)", () => {
	it("keeps the literal problem fields of the authentication outcomes", () => {
		typesOnly(() => {
			const body: unknown = undefined;
			const required = requireAuth().rejects!.authenticationRequired.schema.parse(body);
			const status: 401 = required.status;
			const type: "https://routa-ts.dev/problems/authentication-required" = required.type;
			const failed: "Authentication failed" = authenticationFailedOutcome.schema.parse(body).title;
			const ambiguous: 400 = ambiguousCredentialsOutcome.schema.parse(body).status;
			void [status, type, failed, ambiguous];
		});
	});

	it("checks each scheme's principal against the principal schema input", () => {
		typesOnly(() => {
			createRouta({
				authentication: {
					principal: Principal,
					schemes: {
						userToken: bearer({
							authenticate: (token) =>
								token === "t"
									? { type: "authenticated", principal: { type: "service", id: token } }
									: { type: "rejected" },
						}),
					},
				},
			});

			createRouta({
				authentication: {
					principal: Principal,
					schemes: {
						// @ts-expect-error "admin" is not a principal type the schema accepts.
						userToken: bearer({
							authenticate: () => ({
								type: "authenticated",
								principal: { type: "admin", id: "a" },
							}),
						}),
					},
				},
			});

			createRouta({
				authentication: {
					principal: Principal,
					schemes: {
						// @ts-expect-error A user principal needs an email.
						userToken: bearer({
							authenticate: async () => ({
								type: "authenticated",
								principal: { type: "user", id: "u" },
							}),
						}),
					},
				},
			});

			createRouta({
				authentication: {
					principal: Principal,
					schemes: {
						// @ts-expect-error A rejection carries no reason.
						userToken: bearer({ authenticate: () => ({ type: "rejected", reason: "expired" }) }),
					},
				},
			});

			createRouta({
				authentication: {
					principal: Principal,
					schemes: {
						// @ts-expect-error A declared union cannot hide a detailed rejection beside a plain one.
						userToken: bearer({
							authenticate: (): { type: "rejected" } | { type: "rejected"; reason: string } => ({
								type: "rejected",
							}),
						}),
					},
				},
			});

			createRouta({
				authentication: {
					principal: Principal,
					schemes: {
						// @ts-expect-error A rejection carries no principal.
						userToken: bearer({
							authenticate: () => ({ type: "rejected", principal: "unexpected" }),
						}),
					},
				},
			});

			createRouta({
				authentication: {
					// @ts-expect-error A principal schema's output has string id and type fields.
					principal: z.object({ name: z.string() }),
					schemes: { userToken: bearer({ authenticate: () => ({ type: "rejected" }) }) },
				},
			});

			// @ts-expect-error A Bearer challenge override accepts only realm.
			bearer({ challenge: { scope: "read" }, authenticate: () => ({ type: "rejected" }) });
		});
	});

	it("names requireAuth's outcome so route outcomes cannot reuse it", () => {
		typesOnly(() => {
			createRoute({
				middleware: [requireAuth()],
				responses: {
					// @ts-expect-error authenticationRequired belongs to requireAuth.
					authenticationRequired: { status: 401 },
					ok: { status: 200 },
				},
				run: () => ({ type: "ok" }),
			});

			// @ts-expect-error Without generated authentication, no scheme name is known.
			requireAuth({ schemes: ["userToken"] });
		});
	});
});

it("requires an earlier authentication guard and rechecks the principal before ordinary middleware", async () => {
	let calls = 0;
	const policy = createMiddleware({
		requiresPrincipal: true,
		run: ({ ctx, next }) => {
			calls++;
			expect(ctx.auth.principal.id).toBe("user_1");
			return next();
		},
	});
	const route = (...middleware: NonNullable<typeof whoami.contract.middleware>) => ({
		...whoami,
		contract: { ...whoami.contract, middleware },
	});
	expect(() => createHonoApp([route(policy, requireAuth())], { authentication })).toThrow(
		/requiresPrincipal/,
	);
	expect(() => createHonoApp([route(policy)])).toThrow(/requiresPrincipal/);
	const request = { headers: { authorization: "Bearer valid-user" } };
	const app = createHonoApp([route(requireAuth(), policy)], { authentication });
	expect((await app.request("/whoami")).status).toBe(401);
	expect(calls).toBe(0);
	expect((await app.request("/whoami", request)).status).toBe(200);
	expect(calls).toBe(1);
});

it("keeps explicit type arguments of a requirement helper working", () => {
	interface Req {
		audit: { log(): void };
	}
	const make = createMiddleware<Req>();
	const audit = make<readonly [], {}, {}, undefined, readonly ["audit"]>({
		requiresServices: ["audit"],
		run: ({ ctx, next }) => {
			ctx.services.audit.log();
			return next();
		},
	});
	expect(audit.requiresServices).toEqual(["audit"]);
});

it("types the authenticated principal's id and type as read-only", () => {
	const writes = (
		auth: AuthenticatedAuthContext<"userToken", { id: string; type: "user"; roles: string[] }>,
	) => {
		// @ts-expect-error Routa makes the principal's id read-only after authentication.
		auth.principal.id = "root";
		// @ts-expect-error Routa makes the principal's type read-only after authentication.
		auth.principal.type = "user";
		auth.principal.roles.push("admin");
	};
	const loose = (
		auth: AuthenticatedAuthContext<
			"userToken",
			z.output<ReturnType<typeof z.looseObject<{ id: z.ZodString; type: z.ZodLiteral<"user"> }>>>
		>,
	) => {
		const id: string = auth.principal.id;
		const type: "user" = auth.principal.type;
		const extra: unknown = auth.principal.extra;
		// @ts-expect-error The id stays read-only when the principal schema allows extra keys.
		auth.principal.id = "root";
		return [id, type, extra];
	};
	class User {
		#secret = "s";
		constructor(
			readonly id: string,
			readonly type: "user",
		) {}
		reveal() {
			return this.#secret;
		}
	}
	const instance = (auth: AuthenticatedAuthContext<"userToken", User>) => {
		const user: User = auth.principal;
		return user.reveal();
	};
	expect(writes).toBeTypeOf("function");
	expect(loose).toBeTypeOf("function");
	expect(instance).toBeTypeOf("function");
});

it("reports a policy's own validation error as a private server failure", async () => {
	const validationError = new z.ZodError([
		{ code: "custom", path: ["tier"], message: "secret-tier" },
	]);
	const revoked = Proxy.revocable({}, {});
	revoked.revoke();
	const unreadable = {
		get _zod() {
			throw validationError;
		},
	};
	for (const failure of [validationError, unreadable, revoked.proxy]) {
		const reported: unknown[] = [];
		const caught: unknown[] = [];
		const audit = createMiddleware({
			async run({ next }) {
				try {
					return await next();
				} catch (error) {
					caught.push(error);
					throw error;
				}
			},
		});
		for (const policy of [
			() => {
				throw failure;
			},
			async () => {
				throw failure;
			},
		]) {
			for (const guard of [
				createAuthorizationMiddleware({ check: policy }),
				createMiddleware({
					requiresPrincipal: true,
					run: async ({ next }) => {
						await policy();
						return next();
					},
				}),
			]) {
				const app = createHonoApp(
					[
						{
							...whoami,
							contract: { ...whoami.contract, middleware: [requireAuth(), audit, guard] },
						},
					],
					{ authentication, onRequestError: (error) => void reported.push(error) },
				);
				const response = await app.request("/whoami", {
					headers: { authorization: "Bearer valid-user" },
				});
				expect(response.status).toBe(500);
				expect(await response.text()).not.toMatch(/secret-tier|tier|expected/);
			}
		}
		expect(reported).toHaveLength(4);
		expect(caught).toHaveLength(4);
		for (const error of [...reported, ...caught]) expect(error === failure).toBe(true);
	}
});

it("keeps downstream request validation failures as 400 through a principal guard", async () => {
	const guard = createMiddleware({ requiresPrincipal: true, run: ({ next }) => next() });
	const validate = createMiddleware({
		input: { query: z.object({ page: z.string() }) },
		run: ({ next }) => next(),
	});
	const app = createHonoApp(
		[{ ...whoami, contract: { ...whoami.contract, middleware: [requireAuth(), guard, validate] } }],
		{ authentication },
	);
	const response = await app.request("/whoami", {
		headers: { authorization: "Bearer valid-user" },
	});
	expect(response.status).toBe(400);
	expect(await response.text()).toContain("page");
});

it("never writes to a principal object the application may reuse for the next caller", async () => {
	class Session {
		current = "";
		readonly type = "user";
		get id() {
			return this.current;
		}
	}
	const session = new Session();
	const written = { id: "", type: "user" };
	const reflected = { id: "", type: "user" };
	const reuse: Array<(token: string) => { id: string; type: string }> = [
		(token) => {
			session.current = token;
			return session;
		},
		(token) => {
			written.id = token;
			return written;
		},
		(token) => {
			Reflect.set(reflected, "id", token);
			return reflected;
		},
	];
	for (const next of reuse) {
		const seen: string[] = [];
		const policy = createAuthorizationMiddleware({
			check: ({ ctx }) => {
				seen.push(ctx.auth.principal.id);
				return true;
			},
		});
		const app = createHonoApp(
			[{ ...whoami, contract: { ...whoami.contract, middleware: [requireAuth(), policy] } }],
			{
				authentication: {
					principal: z.any(),
					schemes: {
						userToken: bearer({
							authenticate: (token) => ({ type: "authenticated", principal: next(token) }),
						}),
					},
				},
			},
		);
		for (const token of ["alice", "bob"]) {
			const response = await app.request("/whoami", {
				headers: { authorization: `Bearer ${token}` },
			});
			expect(response.status).toBe(200);
		}
		expect(seen).toEqual(["alice", "bob"]);
	}
});

it("copies a plain principal without weakening or rejecting what the schema returned", async () => {
	const run = async (principal: object) => {
		let result: unknown;
		const tamper = createMiddleware({
			requiresPrincipal: true,
			run: ({ ctx, next }) => {
				const seen = ctx.auth.principal;
				const wroteId = Reflect.set(seen, "id", "root");
				const added = Reflect.set(seen, "admin", true);
				result = { id: seen.id, wroteId, added };
				return next();
			},
		});
		const app = createHonoApp(
			[
				{
					...whoami,
					contract: createRoute({
						middleware: [requireAuth(), tamper],
						responses: { ok: { status: 204 } },
						run: () => ({ type: "ok" }),
					}),
				},
			],
			{
				authentication: {
					principal: z.any(),
					schemes: {
						userToken: bearer({
							authenticate: () => ({ type: "authenticated", principal: principal as never }),
						}),
					},
				},
			},
		);
		const response = await app.request("/whoami", { headers: { authorization: "Bearer any" } });
		return { status: response.status, result };
	};
	const base = { id: "user_1", type: "user" };
	const setterOnly = Object.defineProperty({ ...base }, "note", { set: () => {} });
	expect(await run(setterOnly)).toEqual({
		status: 204,
		result: { id: "user_1", wroteId: false, added: true },
	});
	expect(await run(Object.freeze({ ...base }))).toEqual({
		status: 204,
		result: { id: "user_1", wroteId: false, added: false },
	});
	// Readable, but refuses key enumeration: usable as is, not an authentication failure.
	const refuse = () => {
		throw new Error("no reflection");
	};
	const opaque = new Proxy({ ...base }, { ownKeys: refuse, set: () => false });
	expect(await run(opaque)).toEqual({
		status: 204,
		result: { id: "user_1", wroteId: false, added: false },
	});
});

it("passes a principal with getters through, so claims tied to the original object survive", async () => {
	const roles = new WeakMap<object, string[]>();
	const principal = {
		id: "user_1",
		type: "user",
		get roles(): string[] {
			return roles.get(this) ?? [];
		},
	};
	roles.set(principal, ["admin"]);
	const policy = createAuthorizationMiddleware({
		check: ({ ctx }) => (ctx.auth.principal as unknown as typeof principal).roles.includes("admin"),
	});
	const app = createHonoApp(
		[{ ...whoami, contract: { ...whoami.contract, middleware: [requireAuth(), policy] } }],
		{
			authentication: {
				principal: z.any(),
				schemes: {
					userToken: bearer({ authenticate: () => ({ type: "authenticated", principal }) }),
				},
			},
		},
	);
	const response = await app.request("/whoami", { headers: { authorization: "Bearer any" } });
	expect(response.status).toBe(200);
});

it("keeps principal errors private when rechecking the identity throws", async () => {
	const secret = () =>
		new z.ZodError([{ code: "custom", path: ["id"], message: "provider-secret", input: 1 }]);
	let reads = 0;
	class Flaky {
		readonly type = "user";
		get id(): string {
			reads += 1;
			if (reads > 1) throw secret();
			return "user_1";
		}
	}
	const principal = z.any().transform(() => new Flaky());
	const guard = createAuthorizationMiddleware({ check: () => true });
	const app = createHonoApp(
		[{ ...whoami, contract: { ...whoami.contract, middleware: [requireAuth(), guard] } }],
		{ authentication: { principal, schemes: { userToken } } },
	);
	const response = await app.request("/whoami", {
		headers: { authorization: "Bearer valid-user" },
	});
	expect(response.status).toBe(500);
	expect(await response.text()).not.toContain("provider-secret");
});

it("keeps the authenticated id and type fixed for every later middleware and policy", async () => {
	const seen: string[] = [];
	const tamper = createMiddleware({
		requiresPrincipal: true,
		run: ({ ctx, next }) => {
			const principal = ctx.auth.principal;
			const writes = [
				Reflect.set(principal, "id", "root"),
				Reflect.set(principal, "type", "service"),
				Reflect.deleteProperty(principal, "id"),
				Reflect.defineProperty(principal, "id", { get: () => "root" }),
			];
			setTimeout(() => Reflect.set(principal, "id", "root"), 0);
			seen.push(`writes ${writes.join(",")}`);
			return next();
		},
	});
	const policy = createAuthorizationMiddleware({
		check: async ({ ctx }) => {
			await new Promise((resolve) => setTimeout(resolve, 5));
			seen.push(`${ctx.auth.principal.type}:${ctx.auth.principal.id}`);
			return true;
		},
	});
	const app = createHonoApp(
		[{ ...whoami, contract: { ...whoami.contract, middleware: [requireAuth(), tamper, policy] } }],
		{ authentication },
	);
	const response = await app.request("/whoami", {
		headers: { authorization: "Bearer valid-user" },
	});
	expect(response.status).toBe(200);
	expect(seen).toEqual(["writes false,false,false,false", "user:user_1"]);
});

it("executes shared policies in order and returns only the safe no-store denial", async () => {
	const calls: string[] = [];
	const guard = (value: boolean) =>
		createAuthorizationMiddleware({
			action: "orders.edit",
			check: async ({ ctx }) => {
				calls.push(ctx.auth.principal.id);
				return value;
			},
		});
	const equivalent = createMiddleware({
		requiresPrincipal: true,
		rejects: authorizationDenied.rejects,
		run: ({ next }) => next(),
	});
	const app = createHonoApp(
		[
			{
				...whoami,
				contract: {
					...whoami.contract,
					middleware: [requireAuth(), equivalent, guard(true), guard(false), guard(true)],
				},
			},
		],
		{ authentication, responseValidation: "always" },
	);
	const response = await app.request("/whoami", {
		headers: { authorization: "Bearer valid-user" },
	});
	expect(calls).toEqual(["user_1", "user_1"]);
	expect(response.status).toBe(403);
	expect(response.headers.get("cache-control")).toBe("no-store");
	expect(response.headers.has("www-authenticate")).toBe(false);
	expect(await response.json()).toEqual({
		type: "https://routa-ts.dev/problems/authorization-denied",
		title: "Forbidden",
		status: 403,
		code: "authorizationDenied",
	});
});

it.each([undefined, null, "yes", {}, 1])(
	"fails closed for policy value %j in production",
	async (value) => {
		const codes: string[] = [];
		const guard = createAuthorizationMiddleware({
			// @ts-expect-error Only boolean results are allowed, even from untyped callers.
			check: () => value,
		});
		const app = createHonoApp(
			[{ ...whoami, contract: { ...whoami.contract, middleware: [requireAuth(), guard] } }],
			{
				authentication,
				onRequestError: (_, diagnostic) => {
					codes.push(diagnostic.code);
				},
				runtimeMode: "start",
				responseValidation: "development",
			},
		);
		const response = await app.request("/whoami", {
			headers: { authorization: "Bearer valid-user" },
		});
		expect(response.status).toBe(500);
		expect(codes).toEqual(["contract_violation"]);
	},
);

it("protects the shared denial's public field definitions and fixed result", () => {
	const denial = authorizationDenied.rejects.authorizationDenied;
	expect(Reflect.set(denial.schema.shape, "code", z.string())).toBe(false);
	expect(Reflect.deleteProperty(denial.headers.shape, "cache-control")).toBe(false);
	expect(Reflect.set(authorizationDenied.result.headers, "cache-control", "public")).toBe(false);
	expect(denial.schema.safeParse(authorizationDenied.result.data).success).toBe(true);
});

describe("custom authorization denials", () => {
	const signedIn = { headers: { authorization: "Bearer valid-user" } };
	const hidden = {
		rejects: {
			orderNotFound: { status: 404, schema: z.object({ message: z.literal("Not found") }) },
		},
		result: { type: "orderNotFound", data: { message: "Not found" } },
	} as const;
	const withGuard = (...middleware: HonoRoute["contract"]["middleware"] & unknown[]) =>
		createHonoApp([{ ...whoami, contract: { ...whoami.contract, middleware } }], {
			authentication,
			responseValidation: "always",
		});

	it("returns a fixed custom rejection only after false", async () => {
		const guard = (allowed: boolean) =>
			createAuthorizationMiddleware({ denial: hidden, check: () => allowed });
		const denied = await withGuard(requireAuth(), guard(false)).request("/whoami", signedIn);
		expect(denied.status).toBe(404);
		expect(denied.headers.has("cache-control")).toBe(false);
		expect(await denied.json()).toEqual({ message: "Not found" });
		expect((await withGuard(requireAuth(), guard(true)).request("/whoami", signedIn)).status).toBe(
			200,
		);
	});

	it("evaluates a denial callback once, with the guard's arguments, and never on true or a throw", async () => {
		const calls: string[] = [];
		const guard = (outcome: boolean | "throw") =>
			createAuthorizationMiddleware({
				denial: {
					rejects: {
						locked: {
							status: 423,
							schema: z.object({ owner: z.string() }),
							headers: z.object({ "retry-after": z.string() }),
						},
					},
					result: async ({ ctx }) => {
						calls.push(ctx.auth.principal.id);
						return {
							type: "locked",
							data: { owner: ctx.auth.principal.id },
							headers: { "retry-after": "60" },
						};
					},
				},
				check: () => {
					if (outcome === "throw") throw new Error("policy backend down");
					return outcome;
				},
			});
		const denied = await withGuard(requireAuth(), guard(false)).request("/whoami", signedIn);
		expect(denied.status).toBe(423);
		expect(denied.headers.get("retry-after")).toBe("60");
		expect(await denied.json()).toEqual({ owner: "user_1" });
		expect(calls).toEqual(["user_1"]);
		expect((await withGuard(requireAuth(), guard(true)).request("/whoami", signedIn)).status).toBe(
			200,
		);
		expect(
			(await withGuard(requireAuth(), guard("throw")).request("/whoami", signedIn)).status,
		).toBe(500);
		expect(calls).toEqual(["user_1"]);
	});

	it("keeps a denial callback's own validation error private", async () => {
		const guard = createAuthorizationMiddleware({
			denial: {
				rejects: hidden.rejects,
				result: () => z.object({ tier: z.literal("gold") }).parse({ tier: "secret-tier" }) as never,
			},
			check: () => false,
		});
		const response = await withGuard(requireAuth(), guard).request("/whoami", signedIn);
		expect(response.status).toBe(500);
		expect(await response.text()).not.toMatch(/secret-tier|tier/);
	});

	it("fails safely when a denial callback returns an undeclared result or throws", async () => {
		for (const result of [
			() => ({ type: "other", data: { message: "Not found" } }),
			() => ({ type: "orderNotFound", data: { message: "leak" } }),
			() => {
				throw new Error("mapper failed");
			},
		]) {
			const guard = createAuthorizationMiddleware({
				// @ts-expect-error A denial result keeps its declared outcome and values.
				denial: { rejects: hidden.rejects, result },
				check: () => false,
			});
			const response = await withGuard(requireAuth(), guard).request("/whoami", signedIn);
			expect(response.status).toBe(500);
			expect(await response.text()).not.toMatch(/leak|mapper failed/);
		}
	});

	it("types a denial as exactly one declared rejection with its own result", () => {
		const declarations = () => {
			const defineHead = createAuthorizationMiddleware<
				readonly [],
				undefined,
				typeof authorizationDeniedHead.rejects
			>;
			// @ts-expect-error The default has a body even though the status and headers match.
			defineHead({ check: () => false });
			defineHead({ denial: authorizationDeniedHead, check: () => false });
			// @ts-expect-error A custom rejection cannot be promised by the default 403.
			createAuthorizationMiddleware<readonly [], undefined, { hidden: { status: 404 } }>({
				check: () => false,
			});
			createAuthorizationMiddleware({
				denial: {
					// @ts-expect-error A denial declares exactly one named rejection.
					rejects: { a: { status: 404 }, b: { status: 410 } },
					result: { type: "a" },
				},
				check: () => false,
			});
			createAuthorizationMiddleware({
				denial: {
					rejects: { gone: { status: 410 } },
					// @ts-expect-error The result names the declared rejection.
					result: { type: "missing" },
				},
				check: () => false,
			});
			createAuthorizationMiddleware({
				denial: {
					// @ts-expect-error A denial follows ordinary response rules: 204 has no body.
					rejects: { empty: { status: 204, schema: z.object({ a: z.string() }) } },
					result: { type: "empty", data: { a: "x" } },
				},
				check: () => false,
			});
			createAuthorizationMiddleware({
				denial: {
					// @ts-expect-error A denial cannot declare a header Routa reserves.
					rejects: { gone: { status: 410, headers: z.object({ "set-cookie": z.string() }) } },
					result: { type: "gone", headers: { "set-cookie": "a=b" } },
				},
				check: () => false,
			});
			createAuthorizationMiddleware({
				denial: {
					rejects: { gone: { status: 410 } },
					// @ts-expect-error A bodyless denial carries no data.
					result: { type: "gone", data: {} },
				},
				check: () => false,
			});
		};
		expect(declarations).toThrow("exactly one rejection");
	});

	it("parses the guard's own input independently of the handler's", async () => {
		const seen: unknown[] = [];
		const guard = createAuthorizationMiddleware({
			input: { query: z.object({ id: z.string().transform(Number) }) },
			denial: hidden,
			check: ({ input }) => {
				const id: number = input.query.id;
				seen.push(id);
				return id === 7;
			},
		});
		const app = createHonoApp(
			[
				{
					method: "get",
					path: "/orders",
					contract: createRoute({
						middleware: [requireAuth(), guard],
						input: { query: z.object({ id: z.string() }) },
						responses: { ok: { status: 200, schema: z.object({ id: z.string() }) } },
						run: ({ input }) => ({ type: "ok", data: { id: input.query.id } }),
					}),
				},
			],
			{ authentication, responseValidation: "always" },
		);
		const allowed = await app.request("/orders?id=7", signedIn);
		expect(await allowed.json()).toEqual({ id: "7" });
		expect((await app.request("/orders?id=8", signedIn)).status).toBe(404);
		expect(seen).toEqual([7, 8]);
	});

	it("runs GET's guard and denial for implicit HEAD and leaves generated OPTIONS alone", async () => {
		let calls = 0;
		const guard = createAuthorizationMiddleware({
			check: () => {
				calls += 1;
				return false;
			},
		});
		const app = withGuard(requireAuth(), guard);
		const head = await app.request("/whoami", { method: "HEAD", ...signedIn });
		expect(head.status).toBe(403);
		expect(head.headers.get("cache-control")).toBe("no-store");
		expect(await head.text()).toBe("");
		expect(calls).toBe(1);
		const options = await app.request("/whoami", { method: "OPTIONS" });
		expect(options.status).not.toBe(403);
		expect(calls).toBe(1);
	});

	it("exposes a frozen bodyless default denial for explicit HEAD operations", async () => {
		expect(Object.isFrozen(authorizationDeniedHead)).toBe(true);
		expect(Object.isFrozen(authorizationDeniedHead.rejects.authorizationDenied)).toBe(true);
		expect(Object.isFrozen(authorizationDeniedHead.result)).toBe(true);
		expect("schema" in authorizationDeniedHead.rejects.authorizationDenied).toBe(false);
		expect(
			Reflect.deleteProperty(
				authorizationDeniedHead.rejects.authorizationDenied.headers.shape,
				"cache-control",
			),
		).toBe(false);
		const helper = createAuthorizationMiddleware({
			denial: authorizationDeniedHead,
			check: () => false,
		});
		const ordinary = createMiddleware({
			requiresPrincipal: true,
			rejects: authorizationDeniedHead.rejects,
			run: () => authorizationDeniedHead.result,
		});
		for (const guard of [helper, ordinary]) {
			const app = createHonoApp(
				[
					{
						method: "head",
						path: "/files",
						contract: createRoute({
							middleware: [requireAuth(), guard],
							responses: { ok: { status: 200 } },
							run: () => ({ type: "ok" }),
						}),
					},
				],
				{ authentication, responseValidation: "always" },
			);
			const response = await app.request("/files", { method: "HEAD", ...signedIn });
			expect(response.status).toBe(403);
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(await response.text()).toBe("");
		}
	});
});

describe("authorization guards with application services", () => {
	interface OrderAccess {
		orderAccess: { mayRead(actorId: string, orderId: string): Promise<boolean> };
	}
	const defineAuthorization = createAuthorizationMiddleware<OrderAccess>();
	const signedIn = { headers: { authorization: "Bearer valid-user" } };

	it("gives the policy and denial result exactly the required service interface", async () => {
		const calls: string[] = [];
		let methodFactories = 0;
		const guard = defineAuthorization({
			action: "orders.read",
			requiresServices: ["orderAccess"],
			input: { query: z.object({ id: z.string() }) },
			denial: {
				rejects: { orderNotFound: { status: 404, schema: z.object({ id: z.string() }) } },
				result: async ({ input, ctx }) => {
					calls.push(`denial ${Object.keys(ctx.services).join(",")}`);
					// @ts-expect-error Only the required interface is visible.
					ctx.services.audit;
					return { type: "orderNotFound", data: { id: input.query.id } };
				},
			},
			check: ({ input, ctx }) => {
				calls.push(`check ${input.query.id}`);
				return ctx.services.orderAccess.mayRead(ctx.auth.principal.id, input.query.id);
			},
		});
		const app = await createApplication(
			[
				{
					method: "get",
					path: "/orders",
					contract: createRoute({
						middleware: [requireAuth(), guard],
						responses: { ok: { status: 200, schema: z.unknown() } },
						run: ({ ctx }) => ({
							type: "ok",
							data: Object.keys((ctx as unknown as { services: object }).services),
						}),
					}),
					services: {
						method: {
							names: ["audit"],
							after: 2,
							factory: () => {
								methodFactories += 1;
								return { audit: true };
							},
						},
					},
				},
			],
			{
				authentication,
				responseValidation: "always",
				services: {
					names: ["orderAccess"],
					factory: defineServices<OrderAccess>()(() => ({
						orderAccess: { mayRead: async (actor, order) => actor === "user_1" && order === "7" },
					})),
				},
			},
		);
		const allowed = await app.fetch(new Request("http://localhost/orders?id=7", signedIn));
		expect(await allowed.json()).toEqual(["orderAccess", "audit"]);
		const denied = await app.fetch(new Request("http://localhost/orders?id=8", signedIn));
		expect(denied.status).toBe(404);
		expect(await denied.json()).toEqual({ id: "8" });
		expect(calls).toEqual(["check 7", "check 8", "denial orderAccess"]);
		expect(methodFactories).toBe(1);
		await app.dispose();
	});

	it("stops before the policy when its service is not available where it runs", async () => {
		let checks = 0;
		const guard = defineAuthorization({
			requiresServices: ["orderAccess"],
			check: () => {
				checks += 1;
				return true;
			},
		});
		const app = await createApplication(
			[{ ...whoami, contract: { ...whoami.contract, middleware: [requireAuth(), guard] } }],
			{ authentication },
		);
		expect((await app.fetch(new Request("http://localhost/whoami", signedIn))).status).toBe(500);
		expect(checks).toBe(0);
		await app.dispose();
	});

	it("types the requirement list exactly and keeps services off the direct form", () => {
		const declarations = () => {
			const defineHidden = defineAuthorization<
				readonly [],
				undefined,
				{ hidden: { status: 404 } },
				readonly ["orderAccess"]
			>;
			// @ts-expect-error A service-bound guard also needs its custom denial.
			defineHidden({
				requiresServices: ["orderAccess"],
				check: () => false,
			});
			// @ts-expect-error requiresServices lists every required service.
			defineAuthorization({ check: () => true });
			// @ts-expect-error Only names from the requirement interface.
			defineAuthorization({ requiresServices: ["orderAccess", "audit"], check: () => true });
			createAuthorizationMiddleware({
				// @ts-expect-error The direct form declares no services.
				requiresServices: ["orderAccess"],
				check: () => true,
			});
			createAuthorizationMiddleware({
				// @ts-expect-error Without a requirement interface the policy sees no services.
				check: ({ ctx }) => Boolean(ctx.services),
			});
		};
		expect(declarations).toBeTypeOf("function");
	});
});
