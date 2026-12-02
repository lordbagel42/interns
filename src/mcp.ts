import { execFile } from "node:child_process";
import { createHash, timingSafeEqual } from "node:crypto";
import { readdir } from "node:fs/promises";
import { inspect } from "node:util";
import { SpritesClient } from "@fly/sprites";
import { Effect, Option, Redacted } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppConfig, settingsFile } from "./config.ts";
import { Interns } from "./db.ts";
import { Hr } from "./hr.ts";
import { GuardedWebClient } from "./off-limits.ts";
import { Office } from "./office.ts";

/**
 * An MCP server (Streamable HTTP, JSON responses only) that gives Amp threads the run of production: a shell on the front
 * desk, its databases, any Sprite, the Sprites and Slack APIs, the desks and the working interns. Off unless MCP_TOKEN is
 * set; Amp sends it as a bearer token, and whoever holds it can do anything the front desk can.
 */

const instructions = (
	dataDir: string,
) => `The intern front desk (Intern HR) in production: a Node app on a Fly Machine that hires AI interns from Slack and gives each a Fly Sprite desk (intern-desk-1, -2, ...). Everything here acts on production at once.
- The app is in ${process.cwd()} (src/ is the code; config.ts lists every setting). Edits to it last only until the next deploy or restart; change the repository and push to main to keep them.
- Logs: ${dataDir}/front-desk.log, older in ${dataDir}/front-desk.log.1. Use tail and grep.
- Databases: front-desk (interns, desks, Slack cards, pending hires), pi (every conversation of the interns and engineers) and back-office. Litestream backs them up as they change, so a write is permanent.
- Settings: ${settingsFile(dataDir)} holds KEY=value lines that override the environment; they are read only at boot, so call restart_front_desk after changing it.
- Desks are production Sprites that interns work on. Before you run anything on one, take it out of order with mark_desk_out_of_order, and return it with return_desk_to_service as soon as you are done. Only one desk can be out of order at a time.`;

const MAX_OUTPUT = 30_000;
const clip = (t: string) =>
	t.length > MAX_OUTPUT ? `${t.slice(0, MAX_OUTPUT)}\n(cut at ${MAX_OUTPUT} characters; ask for less)` : t;

const str = (v: unknown) => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const seconds = (v: unknown, fallback: number) =>
	typeof v === "number" && v > 0 ? Math.min(v, 900) * 1000 : fallback * 1000;
const need = (v: unknown, name: string) => {
	const s = str(v);
	return s === undefined ? Effect.fail(`${name} is required.`) : Effect.succeed(s);
};
const attempt = <A>(f: () => Promise<A>) =>
	Effect.tryPromise({ try: f, catch: (e) => (e instanceof Error ? e.message : String(e)) });
const output = (exitCode: number | string, stdout: string, stderr: string) =>
	`exit code ${exitCode}\n${stdout}${stderr ? `\n--- stderr\n${stderr}` : ""}`;

/** Runs a program and settles with its exit code (or why it has none), stdout and stderr; never fails. */
const run = (file: string, args: ReadonlyArray<string>, timeoutMs: number, stdin?: string) =>
	Effect.callback<{ code: number | string; stdout: string; stderr: string }>((resume) => {
		const child = execFile(file, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
			const code = !error
				? 0
				: typeof error.code === "number"
					? error.code
					: error.killed
						? "none, killed at the timeout"
						: error.message;
			resume(Effect.succeed({ code, stdout, stderr }));
		});
		child.stdin?.end(stdin ?? "");
	});

/**
 * Runs one statement in a child process, so a long query or a lock the app holds never stalls the front desk's own
 * event loop. Reads {file, sql, params} as JSON on stdin.
 */
const QUERY = `const { DatabaseSync } = require("node:sqlite");
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
	const { file, sql, params } = JSON.parse(input);
	try {
		const db = new DatabaseSync(file, { timeout: 5000 });
		const statement = db.prepare(sql);
		console.log(statement.columns().length > 0
			? JSON.stringify(statement.all(...params), (_, v) => (typeof v === "bigint" ? Number(v) : v), 1)
			: statement.run(...params).changes + " rows changed");
	} catch (e) {
		process.stderr.write(e.message);
		process.exit(1);
	}
});`;
const DATABASES = ["front-desk", "pi", "back-office"];

const DESK = { type: "string", description: "The desk's name, such as intern-desk-3." };
const TIMEOUT = { type: "number", description: "Seconds before the command is killed. Default 120, at most 900." };

/** Every module of the app, by file name without .ts; main.ts is left out because importing it starts another app. */
const appModules = async () => {
	const files = (await readdir(import.meta.dirname)).filter((f) => f.endsWith(".ts") && f !== "main.ts");
	return Object.fromEntries(
		await Promise.all(files.map(async (f) => [f.slice(0, -3), await import(`./${f}`)] as const)),
	) as Record<string, Record<string, unknown>>;
};
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
	...args: string[]
) => (...values: unknown[]) => Promise<unknown>;

const tools = [
	{
		name: "run_code",
		description: `Code mode: runs JavaScript inside the running front desk, as the body of an async function, with every function the app uses. Returns what it returns (inspected) and anything it passes to log().
In scope:
- hr: every function and piece of state HR's service runs on, in groups: hr.shifts (dismiss(intern, because) lets a working intern go through the real path: their shift ends and they are fired with an exit interview; shift, route(messageEvent), withSeat, letGo, waitlist, wake, recover), hr.hiring (hire, rehire, hireTeammate, ...), hr.onboarding, hr.firing (fire, exitInterview, report, bugreport), hr.teams (roster, board, teamwork, ...), hr.elsewhere, hr.desks (claimDesk, furnish, report, outOfOrder, backInService, ...), hr.services (interns, the database; office, slack, llm, memory, github, backOffice, ...) and hr.state (stints, laidOff, lingering, stopped, seats, ...).
- services: every Effect service the app runs, such as Hr, Interns, Office, Slack, Llm, Memory, Github, BackOffice and AppConfig (settings).
- modules: every module in src/ by file name, such as modules.config or modules.persona, with all its exports.
- Effect: the effect library's Effect module. run(effect) runs an Effect with the app's services and resolves with its result.
For example: const i = await run(hr.services.interns.byNumber(12)); await run(hr.shifts.dismiss(i.value, "by an admin")).`,
		inputSchema: {
			type: "object",
			properties: { code: { type: "string", description: "The async function's body; use return for the result." } },
			required: ["code"],
		},
	},
	{
		name: "run_on_front_desk",
		description:
			"Runs a bash command on the front desk's Fly Machine, in the app's directory, with the app's environment (secrets included). Returns the exit code, stdout and stderr.",
		inputSchema: {
			type: "object",
			properties: { command: { type: "string" }, timeout_seconds: TIMEOUT },
			required: ["command"],
		},
	},
	{
		name: "query_database",
		description:
			"Runs one SQL statement on a production SQLite database and returns its rows as JSON, or how many rows it changed. Writes are live and permanent.",
		inputSchema: {
			type: "object",
			properties: {
				sql: { type: "string" },
				params: { type: "array", description: "Values for the statement's ? placeholders, in order." },
				database: { type: "string", enum: DATABASES, description: "Default front-desk." },
			},
			required: ["sql"],
		},
	},
	{
		name: "run_on_sprite",
		description:
			"Runs a bash command on any Sprite, such as a desk, as its sprite user. Returns the exit code, stdout and stderr. Take a desk out of order before you change anything on it.",
		inputSchema: {
			type: "object",
			properties: {
				sprite: { type: "string", description: "The Sprite's name, such as intern-desk-3." },
				command: { type: "string" },
				stdin: { type: "string", description: "Text piped to the command's stdin, such as a file to write." },
				timeout_seconds: TIMEOUT,
			},
			required: ["sprite", "command"],
		},
	},
	{
		name: "sprites_api",
		description:
			"Calls the Sprites REST API (https://api.sprites.dev) with the front desk's token, for anything run_on_sprite can't do: list, create or delete Sprites (GET/POST /v1/sprites, DELETE /v1/sprites/{name}), list, create and restore checkpoints (GET /v1/sprites/{name}/checkpoints, POST /v1/sprites/{name}/checkpoint, POST /v1/sprites/{name}/checkpoints/{id}/restore), services, and network and URL policies. Returns the status and the response body.",
		inputSchema: {
			type: "object",
			properties: {
				method: { type: "string", description: "GET, POST, PUT, PATCH or DELETE." },
				path: { type: "string", description: "Starting with /v1/." },
				body: { type: "object", description: "JSON request body." },
			},
			required: ["method", "path"],
		},
	},
	{
		name: "slack_api",
		description:
			"Calls any Slack Web API method as the Intern HR bot, which posted every message from HR and the interns, such as conversations.replies, chat.postMessage, chat.update or chat.delete. Returns Slack's JSON response.",
		inputSchema: {
			type: "object",
			properties: { method: { type: "string", description: "Such as chat.update." }, args: { type: "object" } },
			required: ["method"],
		},
	},
	{
		name: "list_desks",
		description:
			"Lists the desks and what is happening at each: free, busy with a working intern, being set up, or out of order and why.",
		inputSchema: { type: "object", properties: {} },
	},
	{
		name: "mark_desk_out_of_order",
		description:
			"Takes a desk out of order so HR hires and rehires nobody onto it, so no intern loses work to what you run there. Only one desk may be out of order at a time, so do all your testing on one desk and return it as soon as you finish. Use it before anything you run on a desk, such as restoring checkpoints, cloning, starting services or pushing test branches. Fails while an intern works there; take another desk. A fired intern whose files are on the desk retires, so their rehire goes to another desk.",
		inputSchema: {
			type: "object",
			properties: {
				desk: DESK,
				note: {
					type: "string",
					description:
						"Who took it and why, for people reading list_desks, such as your Amp thread URL and what you are testing.",
				},
			},
			required: ["desk", "note"],
		},
	},
	{
		name: "return_desk_to_service",
		description:
			"Puts an out-of-order desk back in service. The next intern there gets it wiped back to its golden checkpoint, so stop any services you started there first.",
		inputSchema: { type: "object", properties: { desk: DESK }, required: ["desk"] },
	},
	{
		name: "message_intern",
		description:
			"Adds a message to a working intern's current task, as if their requester wrote it in the middle of the shift. Fails when the intern isn't running anything.",
		inputSchema: {
			type: "object",
			properties: { number: { type: "number", description: "The intern's number." }, text: { type: "string" } },
			required: ["number", "text"],
		},
	},
	{
		name: "restart_front_desk",
		description:
			"Restarts the front desk in 2 seconds, so it reads its settings again. Working interns pause and carry on afterwards; this MCP server is unreachable for about 20 seconds.",
		inputSchema: { type: "object", properties: {} },
	},
];

const sameToken = (header: string | undefined, token: Redacted.Redacted) => {
	const digest = (s: string) => createHash("sha256").update(s).digest();
	return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${Redacted.value(token)}`));
};

const call = (name: unknown, args: Record<string, unknown>) =>
	Effect.gen(function* () {
		const { dataDir, spritesToken, slackToken, access } = yield* AppConfig;
		const { desks, internals } = yield* Hr;
		switch (name) {
			case "run_code": {
				const code = yield* need(args.code, "code");
				const context = yield* Effect.context<never>();
				const run = Effect.runPromiseWith(context);
				const services = Object.fromEntries(
					[...context.mapUnsafe].map(([key, service]) => [key.replace(/^.*\//, ""), service]),
				);
				const logs: string[] = [];
				const log = (...values: unknown[]) =>
					logs.push(values.map((v) => (typeof v === "string" ? v : inspect(v, { depth: 4 }))).join(" "));
				const result = yield* attempt(async () =>
					new AsyncFunction("hr", "services", "modules", "Effect", "run", "log", code)(
						internals,
						services,
						await appModules(),
						Effect,
						run,
						log,
					),
				);
				return [...logs, inspect(result, { depth: 4 })].join("\n");
			}
			case "run_on_front_desk": {
				const command = yield* need(args.command, "command");
				const r = yield* run("bash", ["-c", command], seconds(args.timeout_seconds, 120));
				return output(r.code, r.stdout, r.stderr);
			}
			case "query_database": {
				const sql = yield* need(args.sql, "sql");
				const database = str(args.database) ?? "front-desk";
				if (!DATABASES.includes(database))
					return yield* Effect.fail(`There is no ${database} database; use ${DATABASES.join(", ")}.`);
				const params = Array.isArray(args.params) ? args.params : [];
				const input = JSON.stringify({ file: `${dataDir}/${database}.sqlite`, sql, params });
				const r = yield* run(process.execPath, ["-e", QUERY], 120_000, input);
				return r.code === 0 ? r.stdout.trimEnd() : yield* Effect.fail(r.stderr || `exit code ${r.code}`);
			}
			case "run_on_sprite": {
				const sprite = yield* need(args.sprite, "sprite");
				const command = yield* need(args.command, "command");
				const r = yield* attempt(() =>
					new SpritesClient(Redacted.value(spritesToken)).sprite(sprite).execFileHTTP("bash", ["-lc", command], {
						...(typeof args.stdin === "string" ? { input: args.stdin } : {}),
						timeout: seconds(args.timeout_seconds, 120),
					}),
				);
				return output(r.exitCode, String(r.stdout), String(r.stderr));
			}
			case "sprites_api": {
				const method = (yield* need(args.method, "method")).toUpperCase();
				const path = yield* need(args.path, "path");
				return yield* attempt(async () => {
					const r = await fetch(`https://api.sprites.dev${path.startsWith("/") ? path : `/${path}`}`, {
						method,
						headers: { authorization: `Bearer ${Redacted.value(spritesToken)}`, "content-type": "application/json" },
						...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
						signal: AbortSignal.timeout(300_000),
					});
					return `${r.status} ${r.statusText}\n${await r.text()}`;
				});
			}
			case "slack_api": {
				const method = yield* need(args.method, "method");
				const body = typeof args.args === "object" && args.args !== null ? (args.args as Record<string, unknown>) : {};
				const r = yield* attempt(() =>
					new GuardedWebClient(Redacted.value(slackToken), undefined, access.blockedDms).apiCall(method, body),
				);
				return JSON.stringify(r);
			}
			case "list_desks":
				return yield* desks.report;
			case "mark_desk_out_of_order":
				return yield* desks.outOfOrder(yield* need(args.desk, "desk"), yield* need(args.note, "note"));
			case "return_desk_to_service":
				return yield* desks.backInService(yield* need(args.desk, "desk"));
			case "message_intern": {
				const text = yield* need(args.text, "text");
				const intern = yield* (yield* Interns).byNumber(Number(args.number));
				if (Option.isNone(intern)) return yield* Effect.fail(`There is no intern #${String(args.number)}.`);
				const steered = yield* (yield* Office).steer(intern.value.conversationId, text);
				return steered
					? `${intern.value.name} got the message.`
					: yield* Effect.fail(`${intern.value.name} isn't running anything (${intern.value.status}).`);
			}
			case "restart_front_desk":
				// A clean shutdown; fly.toml's restart policy starts the machine again.
				setTimeout(() => process.kill(process.pid, "SIGTERM"), 2000);
				return "Restarting in 2 seconds.";
			default:
				return yield* Effect.fail(`There is no tool named ${String(name)}.`);
		}
	}).pipe(
		Effect.match({
			onSuccess: (t) => ({ content: [{ type: "text", text: clip(t) }] }),
			onFailure: (t) => ({ content: [{ type: "text", text: clip(t) }], isError: true }),
		}),
	);

type Rpc = { readonly id?: unknown; readonly method?: unknown; readonly params?: unknown };

const answer = (rpc: Rpc) =>
	Effect.gen(function* () {
		const params = (typeof rpc.params === "object" && rpc.params !== null ? rpc.params : {}) as Record<string, unknown>;
		switch (rpc.method) {
			case "initialize":
				return {
					result: {
						protocolVersion: str(params.protocolVersion) ?? "2025-06-18",
						capabilities: { tools: {} },
						serverInfo: { name: "intern-front-desk", version: "1.0.0" },
						instructions: instructions((yield* AppConfig).dataDir),
					},
				};
			case "ping":
				return { result: {} };
			case "tools/list":
				return { result: { tools } };
			case "tools/call": {
				const args = typeof params.arguments === "object" && params.arguments !== null ? params.arguments : {};
				return { result: yield* call(params.name, args as Record<string, unknown>) };
			}
			default:
				return { error: { code: -32601, message: `Method not found: ${String(rpc.method)}` } };
		}
	});

export const mcp = HttpRouter.add(
	"*",
	"/mcp",
	Effect.gen(function* () {
		const { mcpToken } = yield* AppConfig;
		const request = yield* HttpServerRequest.HttpServerRequest;
		if (Option.isNone(mcpToken)) return HttpServerResponse.empty({ status: 404 });
		if (!sameToken(request.headers.authorization, mcpToken.value)) return HttpServerResponse.empty({ status: 401 });
		// No server-sent events: every answer comes back as the POST's JSON body.
		if (request.method !== "POST") return HttpServerResponse.empty({ status: 405, headers: { allow: "POST" } });
		const parsed = yield* Effect.option(request.json);
		const rpc = Option.getOrUndefined(parsed) as Rpc | undefined;
		if (typeof rpc !== "object" || rpc === null || Array.isArray(rpc))
			return HttpServerResponse.jsonUnsafe(
				{ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Send one JSON-RPC request per POST." } },
				{ status: 400 },
			);
		// A notification, such as notifications/initialized, gets no answer.
		if (rpc.id === undefined) return HttpServerResponse.empty({ status: 202 });
		const result = yield* answer(rpc).pipe(
			Effect.catchCause((cause) =>
				Effect.logError("MCP request failed", cause).pipe(
					Effect.as({ error: { code: -32603, message: "Internal error; the front desk's log has the details." } }),
				),
			),
		);
		return HttpServerResponse.jsonUnsafe({ jsonrpc: "2.0", id: rpc.id, ...result });
	}),
);
