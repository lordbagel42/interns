import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	createRegistry,
	defineDoc,
	defineExtension,
	type EntryId,
	type EntryRecord,
	Harness,
} from "@earendil-works/pi-durable";
import { createNodePhotonImages } from "@earendil-works/pi-durable/images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { SpritesClient, type StreamMessage } from "@fly/sprites";
import { createSpritesExtension, SpritesEnvPool } from "@flydotio/pi-durable-sprites";
import { systemPrompt } from "@openuidev/channels/slack";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { AppConfig } from "./config.ts";
import { makeDrain } from "./drain.ts";
import type { Subscription, WatchRequest } from "./github.ts";
import { CLAUDE_PROVIDER, Llm, PROVIDER } from "./llm.ts";
import type { Mood, Persona } from "./persona.ts";
import { makeThrottle } from "./throttle.ts";
import { type Step, toSteps } from "./timeline.ts";
import { internTools, OPENUI_DIR } from "./tools.ts";

const context = BACKGROUND_CONTEXT;

export class OfficeError extends Schema.TaggedError<OfficeError>()("OfficeError", {
	op: Schema.String,
	message: Schema.String,
}) {}

/** Fly would not create a Sprite: the plan's Sprite limit is reached. */
export class NoDesk extends Schema.TaggedError<NoDesk>()("NoDesk", {
	message: Schema.String,
}) {}

/** An entry as a timeline needs it: its messages, with each image's base64 data dropped and its type kept. */
const withoutImages = ({ id, conversationId, kind, model }: EntryRecord): EntryRecord => ({
	id,
	conversationId,
	kind,
	...(model && {
		model: model.map((m) =>
			Array.isArray(m.content)
				? ({
						...m,
						content: m.content.map((p: { type: string }) => (p.type === "image" ? { ...p, data: "" } : p)),
					} as typeof m)
				: m,
		),
	}),
});

/** Run on a desk: GETs argv[1] from its gateway's GitHub connector and prints the JSON, or fails with GitHub's reply. */
const GITHUB_GET = `const list = await (await fetch("https://api.sprites.dev/v1/gateway/list")).json();
const gh = (list.connections ?? []).find((c) => c.provider === "github");
if (!gh) { console.error("no GitHub connector on this desk's gateway"); process.exit(1); }
const res = await fetch(gh.gateway_base_url + process.argv[1], { headers: { accept: "application/vnd.github+json" } });
const text = await res.text();
if (!res.ok) { console.error(res.status + " " + text.slice(0, 160)); process.exit(1); }
process.stdout.write(text);`;

/** Installs what a fresh Sprite lacks (Postgres, Redis, a headless browser, ...). Takes about four minutes. */
const PROVISION = readFileSync(new URL("../sprite/provision.sh", import.meta.url), "utf8");
/** The golden checkpoint's comment names the provision.sh it was made with, so HR can tell which desks are outdated. */
const GOLDEN = `golden ${createHash("sha256").update(PROVISION).digest("hex").slice(0, 12)}`;

const CARD_GUIDE = `# Slack cards (OpenUI)

The card tool posts an interactive card in your Slack thread: headers, field grids, tables, charts, buttons, selects and forms. When someone clicks a button or picks an option, the card updates in place on its own; you don't hear about clicks. Its program argument is OpenUI Lang, described below (written for a model whose whole reply is a card; for you, that reply is the program). Cards have no Query() or Mutation(): write the data into the program.

---

${systemPrompt}`;

/**
 * Files every desk gets on each reset, so a deploy updates them without setting desks up again: the OpenUI dashboard
 * kit that `pnpm --dir sprite/openui build` writes, and the card guide. Without a build, desks get only the guide.
 */
const openuiFiles = (): Record<string, string> => {
	const dist = new URL("../sprite/openui/dist/", import.meta.url);
	const kit = existsSync(dist)
		? Object.fromEntries(readdirSync(dist).map((name) => [name, readFileSync(new URL(name, dist), "utf8")]))
		: {};
	return { ...kit, "slack-cards.md": CARD_GUIDE };
};

/** Commands from sprite/ installed on each reset like the OpenUI files, so a deploy updates them on every desk. */
const COMMANDS = Object.fromEntries(
	["firecrawl", "mail", "site", "git-remote-gh", "pkill", "browser"].map((name) => [
		name,
		readFileSync(new URL(`../sprite/${name}`, import.meta.url), "utf8"),
	]),
);

/** Firecrawl's official agent skills, by path under the desk's shared skills directory, beside the gateway skill. */
const FIRECRAWL_SKILLS = (() => {
	const root = new URL("../sprite/firecrawl-skills/", import.meta.url);
	const files: Record<string, string> = {};
	const walk = (dir: URL, at: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }))
			if (entry.isDirectory()) walk(new URL(`${entry.name}/`, dir), `${at}${entry.name}/`);
			else if (entry.name.endsWith(".md") && at)
				files[`${at}${entry.name}`] = readFileSync(new URL(entry.name, dir), "utf8");
	};
	walk(root, "");
	return files;
})();
const SKILLS_DIR = "/home/sprite/.sprite-shared/skills";
/** Opens agent-browser (left running for the intern) and starts and stops Playwright's Chromium. No single quotes. */
const WARM_BROWSERS = `agent-browser open about:blank; cd /home/sprite && node -e "require(\\"playwright\\").chromium.launch().then((b) => b.close())"`;

/** How long a shutdown waits for running tool calls; fly.toml's kill_timeout (300 s) leaves room to close after. */
const DRAIN_MS = 240_000;

/**
 * Waits out a checkpoint or restore stream. The server reports a failed one as an `error` event that the stream's own
 * `processAll` passes over, which made a failed restore look done and sent the wipe's calls to a Sprite mid-failure.
 */
const finish = async (stream: { processAll(handler: (m: StreamMessage) => void): Promise<void> }) => {
	// Only the last event counts: an `error` that more events follow is not fatal.
	let last: StreamMessage | undefined;
	await stream.processAll((m) => {
		last = m;
	});
	if (last?.type === "error") throw new Error(last.error ?? last.data ?? "checkpoint operation failed");
};

const isSpriteLimit = (e: unknown) => /limited to \d+ sprites|sprite limit/i.test(String(e));

export type HandIn = {
	readonly result: string;
	readonly mood: Mood;
	readonly lastWords: string;
	readonly jobTitle: string;
};

/** `followUpTo` names an earlier report this one adds to or corrects. */
export type Issue = { readonly title: string; readonly details: string; readonly followUpTo?: string | undefined };

/** What a running intern's tools report to HR. Lives in memory: a restart loses it, and HR falls back to the transcript. */
export type Desk = {
	say(text: string): Promise<void>;
	/** Posts somewhere other than the intern's own thread; resolves to what the intern hears back. */
	message(to: string, text: string): Promise<string>;
	/** Deletes one of the intern's own messages, by Slack link or "last"; resolves to what the intern hears back. */
	unsend(target: string): Promise<string>;
	handIn(work: HandIn): void;
	/** Posts a file from the intern's computer in the Slack thread. Rejects with a reason the intern can act on. */
	share(filename: string, data: Uint8Array, comment: string): Promise<void>;
	/** HR's facts about the intern: who they are, their shift clock, their desk and its health, as text. */
	whoami(): Promise<string>;
	/** Sends a bug report to the maintainers. Resolves to its ID, or undefined when it could not be sent. */
	report(issue: Issue): Promise<string | undefined>;
	/** Posts an OpenUI card in the thread. Resolves to what the intern hears back: posted, or the program's errors. */
	card(program: string): Promise<string>;
	/** Asks HR's memory of people and past internships; undefined when it knows nothing relevant. */
	recall(question: string): Promise<string | undefined>;
	/** Listens for new GitHub events and delivers each to the intern as a message between its tool calls. */
	watch(request: WatchRequest): Promise<Subscription>;
	/**
	 * Puts the intern on leave until the event `until` names, with the task they do when it happens. Resolves to what HR
	 * says back: the leave is on, or why it is not.
	 */
	leave(until: string, task: string): Promise<string>;
	/** The team's shared board; resolves to what the intern hears back. Solo interns get a note that they work alone. */
	team(request: TeamRequest): Promise<string>;
	/** A coordinator hires a teammate onto their desk; resolves to what the coordinator hears back. */
	hireTeammate(job: string, count: number): Promise<string>;
	/** Calls a senior engineer into the thread; resolves to their answer, or why there is none. */
	askEngineer(question: string, context: string, big: boolean): Promise<string>;
	/** Calls a Slack Web API method as the Intern HR bot. Resolves to Slack's response; rejects with Slack's error. */
	slack(method: string, args: Record<string, unknown>): Promise<unknown>;
	/** Searches public Slack channels. Resolves to Slack's response; rejects with a reason the intern can act on. */
	searchSlack(args: Record<string, unknown>): Promise<unknown>;
	/** Downloads a file Slack hosts, such as a canvas. */
	slackFile(url: string): Promise<Uint8Array>;
	/** Sends the person who hired the intern a private Slack message from the intern; resolves to what the intern hears. */
	dmHirer(text: string): Promise<string>;
};

/** One thing an intern does on their team's board. */
export type TeamRequest =
	| { readonly action: "message"; readonly text: string }
	| { readonly action: "list" }
	| { readonly action: "add"; readonly text: string }
	| { readonly action: "claim" | "release"; readonly id: string }
	| { readonly action: "done"; readonly id: string; readonly result: string };

/** A snapshot of a Sprite's health for bug reports; never fails the command, so partial output still arrives. */
const DIAGNOSE = `echo "setup finished: $(test -f /home/sprite/.intern-ready && echo yes || echo no)"
uptime; df -h / | tail -1; free -m | sed -n 2p
echo "--- /tmp/provision.log, last 20 lines"; tail -n 20 /tmp/provision.log 2>&1; true`;

/** Tool-call markup the model wrote out as text instead of making the call. */
const LEAKED_CALL = /<\/?(arg_key|arg_value|tool_call)>/;

export type RunOutcome = {
	readonly ok: boolean;
	/** The intern's last words to the model's user, when it never called hand_in. */
	readonly lastAnswer: string | undefined;
	readonly reason: string | undefined;
};

/** Which Sprite a conversation's tools run in. */
const SpriteDoc = defineDoc<{ name: string | null }>({
	kind: "intern.sprite",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ name: null }),
	// One tiny field, written once: always store it whole.
	checkpointWhen: () => true,
});

/** The senior engineer an intern called in, kept with the intern's conversation so a restart doesn't replace them. */
export type OnCall = { readonly persona: Persona; readonly conversationId: number; readonly big: boolean };
const EngineerDoc = defineDoc<{ engineer: OnCall | null }>({
	kind: "intern.engineer",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ engineer: null }),
	checkpointWhen: () => true,
});

/**
 * The office: Pi Durable on the front desk, with each intern's tools running in that intern's own Sprite. Conversations,
 * model calls and every credential stay here; a Sprite only ever sees commands and files.
 */
export class Office extends Context.Service<
	Office,
	{
		/**
		 * Creates a desk Sprite, installs the dev tools on it, and checkpoints it. Returns the golden checkpoint ID. Takes a
		 * few minutes.
		 */
		setUpDesk(sprite: string): Effect.Effect<string, OfficeError | NoDesk>;
		/** Whether a desk's golden checkpoint was made with this deploy's provision.sh. */
		goldenIsCurrent(sprite: string, golden: string): Effect.Effect<boolean, OfficeError>;
		/** Runs this deploy's provision.sh on a desk's golden checkpoint and checkpoints that. Returns the new golden ID. */
		refreshDesk(sprite: string, golden: string): Effect.Effect<string, OfficeError>;
		/** Rolls a desk back to its golden checkpoint, wiping the last occupant's files, and waits until it's usable. */
		resetDesk(sprite: string, golden: string): Effect.Effect<void, OfficeError>;
		/** When a Sprite was created, in milliseconds since the epoch. */
		createdAt(sprite: string): Effect.Effect<number, OfficeError>;
		/** Deletes a Sprite for good. */
		destroy(sprite: string): Effect.Effect<void, OfficeError>;
		/** Starts a new intern's conversation, working at `sprite`. Returns the conversation ID. */
		/** A new conversation at `sprite`; `model` picks another provider's model, such as Claude for engineers. */
		hire(
			sprite: string,
			instructions: string,
			model?: { readonly provider: string; readonly modelId: string },
		): Effect.Effect<number, OfficeError>;
		/** Moves an intern's tools to another Sprite, for a rehire at a different desk. */
		move(conversationId: number, sprite: string): Effect.Effect<void, OfficeError>;
		/**
		 * Runs one task to the end. `desk` receives the intern's status lines and hand-in. Without `input`, it rejoins the
		 * run Pi Durable resumed after a restart and waits for it to finish.
		 */
		work(conversationId: number, input: string | undefined, desk: Desk): Effect.Effect<RunOutcome, OfficeError>;
		/** Everything the intern has been told, thought, said and run, oldest first. */
		timeline(conversationId: number): Effect.Effect<ReadonlyArray<Step>, OfficeError>;
		/** GETs a GitHub REST path from `sprite`, through its Sprites API gateway's GitHub connector; resolves to the JSON. */
		githubGet(sprite: string, path: string): Effect.Effect<unknown, OfficeError>;
		/** Stops whatever the intern is doing; its running task ends as aborted. */
		abort(conversationId: number): Effect.Effect<void, OfficeError>;
		/** Adds a message to a running task; false when the intern is idle. */
		steer(conversationId: number, text: string): Effect.Effect<boolean>;
		/** Replaces the intern's standing instructions, e.g. a new style brief on rehire. */
		brief(conversationId: number, instructions: string): Effect.Effect<void, OfficeError>;
		/** The desk's public URL, which wakes the Sprite and reaches the intern's http_port service. */
		url(sprite: string): Effect.Effect<string | undefined>;
		/** Whether the intern is still waiting on a GitHub subscription, which keeps their shift clock from ending. */
		listening(conversationId: number): Effect.Effect<boolean>;
		/** The senior engineer an intern's conversation called in, if any. */
		engineer(conversationId: number): Effect.Effect<OnCall | undefined>;
		setEngineer(conversationId: number, engineer: OnCall): Effect.Effect<void, OfficeError>;
		/** Stops every GitHub subscription the intern started and lets go of their desk's tools; HR calls it on firing. */
		stopWatches(conversationId: number): Effect.Effect<void>;
		/** Lets go of the Sprite's connection so it can sleep. Its files stay until the desk goes to someone else. */
		fire(sprite: string): Effect.Effect<void>;
		/** Setup progress, load, disk and memory of a Sprite, as text for a bug report. */
		diagnose(sprite: string): Effect.Effect<string, OfficeError>;
	}
>()("interns/Office") {
	static readonly layer = Layer.effect(
		Office,
		Effect.gen(function* () {
			const { spritesToken, dataDir, semojiUrl } = yield* AppConfig;
			const llm = yield* Llm;
			const client = new SpritesClient(Redacted.value(spritesToken));
			const sprites = yield* Effect.acquireRelease(
				Effect.sync(() => new SpritesEnvPool({ client })),
				(pool) => Effect.sync(() => pool.close()),
			);
			const desks = new Map<number, Desk>();
			/** GitHub subscriptions per conversation, stopped when the shift ends so nothing polls for a fired intern. */
			const watches = new Map<number, Set<Subscription>>();
			const stopWatches = (conversationId: number): number => {
				const running = watches.get(conversationId);
				watches.delete(conversationId);
				if (!running) return 0;
				for (const sub of running) sub.stop();
				return running.size;
			};

			/**
			 * The entries of recent conversations read so far, oldest first, without image data or payloads. Entries never
			 * change once written, so a timeline reads only the new ones: parsing a whole shift's screenshots on every
			 * transcript poll and every HR check kept the front desk's one shared CPU busy, and the interns' tools waited.
			 */
			const seen = new Map<number, ReadonlyArray<EntryRecord>>();
			/** Everything a conversation has been told, thought, said and run, oldest first. */
			const stepsOf = async (conversationId: number) => {
				const c = await harness.conversation(conversationId as ConversationId, context);
				if (!c) throw new Error(`no conversation ${conversationId}`);
				const known = seen.get(conversationId) ?? [];
				const last = known.at(-1)?.id;
				// Pages come newest first; a shift is a few hundred entries at most.
				const newestFirst: EntryRecord[] = [];
				let cursor: Parameters<typeof c.entries>[2];
				do {
					const page = await c.entries(
						last === undefined ? {} : { minEntryId: (last + 1) as EntryId },
						200,
						cursor,
						context,
					);
					newestFirst.push(...page.items);
					cursor = page.next;
				} while (cursor !== undefined && newestFirst.length < 2000);
				const entries = [...known, ...newestFirst.reverse().map(withoutImages)];
				seen.delete(conversationId);
				seen.set(conversationId, entries);
				// Room for every intern on a big team; past it, each read would re-parse a whole conversation.
				for (const oldest of seen.keys()) if (seen.size > 400) seen.delete(oldest);
				return toSteps(entries);
			};

			const registry = createRegistry();
			// read shows interns images; full-page screenshots get shrunk to the model's limits instead of refused.
			registry.install(createCodingTools({ images: yield* Effect.promise(() => createNodePhotonImages()) }));
			registry.install(createSpritesExtension());
			registry.install(
				defineExtension({
					name: "intern",
					tools: internTools({ desks, watches, stopWatches, stepsOf, semojiUrl: Option.getOrUndefined(semojiUrl) }),
				}),
			);
			// A senior engineer's calls pass the drain: an intern's ask_senior_engineer that is running waits on them.
			const drain = makeDrain(
				async (id) =>
					(await (await harness.conversation(id, context))?.agent(context))?.model?.provider === CLAUDE_PROVIDER,
			);
			registry.install(drain.extension);
			registry.install(makeThrottle());
			const openui = openuiFiles();
			if (!openui["server.mjs"]) yield* Effect.logWarning("sprite/openui isn't built; desks get no dashboard kit");

			const harness = yield* Effect.acquireRelease(
				Effect.promise(async () =>
					Harness.open(
						await openNodeSqliteStorage(`${dataDir}/pi.sqlite`),
						{
							models: llm.models,
							registry,
							settings: { toolExecution: "sequential" },
							env: async ({ conversationId, cwd, read }, ctx) => {
								const name = (await read.snapshot(SpriteDoc, conversationId, ctx))?.name;
								return name ? sprites.env(name, { cwd }) : undefined;
							},
						},
						context,
					),
				),
				(h) => Effect.promise(() => h.close(context)),
			);
			harness.resume();
			// Runs before the Harness closes: a deploy lets running tool calls finish instead of cutting them off.
			yield* Effect.addFinalizer(() =>
				Effect.gen(function* () {
					const running = drain.running();
					if (running > 0) yield* Effect.logInfo(`draining: waiting for ${running} running tool call(s)`);
					const started = Date.now();
					const left = yield* Effect.promise(() => drain.drain(DRAIN_MS));
					yield* Effect.logInfo(
						`drained in ${((Date.now() - started) / 1000).toFixed(1)}s${left ? `; cutting off ${left} still running` : ""}`,
					);
				}),
			);

			const op = <A>(name: string, f: () => Promise<A>) =>
				Effect.tryPromise({
					try: f,
					catch: (e) => new OfficeError({ op: name, message: String(e) }),
				});
			const conversation = (id: number) =>
				op("conversation", async () => {
					const c = await harness.conversation(id as ConversationId, context);
					if (!c) throw new Error(`no conversation ${id}`);
					return c;
				});

			const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
			/** Polls `file args` until it exits 0, for up to `seconds`. */
			const until = async (sprite: string, seconds: number, file: string, args: string[]) => {
				for (let i = 0; i < seconds; i++) {
					if (
						await client
							.sprite(sprite)
							.execFile(file, args)
							.then(
								() => true,
								() => false,
							)
					)
						return;
					await sleep(1000);
				}
				throw new Error(`${sprite}: ${file} ${args.join(" ")} never succeeded`);
			};

			/** Runs provision.sh on a Sprite and checkpoints the result as its golden checkpoint, whose ID it returns. */
			const provision = async (name: string) => {
				const sprite = client.sprite(name);
				await sprite.execFileHTTP(
					"bash",
					[
						"-c",
						"rm -f /home/sprite/.intern-ready && cat > /tmp/provision.sh && chmod +x /tmp/provision.sh && (setsid nohup /tmp/provision.sh > /tmp/provision.log 2>&1 &)",
					],
					{ input: PROVISION },
				);
				await until(name, 900, "test", ["-f", "/home/sprite/.intern-ready"]);
				// Demos are for the Slack thread, so anyone with the link may open them.
				await sprite.updateURLSettings({ auth: "public" });
				// Postgres shut down cleanly answers about 4 s after each restore; checkpointed running, it recovers first (8 to 16 s).
				await sprite.execFile("sprite-env", ["services", "stop", "postgres"]);
				await finish(await sprite.createCheckpoint(GOLDEN));
				await sprite.execFile("sprite-env", ["services", "start", "postgres"]);
				const golden = (await sprite.listCheckpoints()).find((c) => c.comment === GOLDEN);
				if (!golden) throw new Error(`${name}: golden checkpoint missing`);
				return golden.id;
			};

			return Office.of({
				setUpDesk: (name) =>
					Effect.tryPromise({
						try: async () => {
							await client.deleteSprite(name).catch(() => {});
							await client.createSprite(name);
							return provision(name);
						},
						catch: (e) =>
							isSpriteLimit(e)
								? new NoDesk({ message: String(e) })
								: new OfficeError({ op: "setUpDesk", message: String(e) }),
					}),
				goldenIsCurrent: (name, golden) =>
					// A week-old golden counts as outdated too, so Chrome and the other tools on it get their security updates.
					op("goldenIsCurrent", async () =>
						(await client.sprite(name).listCheckpoints()).some(
							(c) => c.id === golden && c.comment === GOLDEN && Date.now() - c.createTime.getTime() < 7 * 86_400_000,
						),
					),
				refreshDesk: (name, golden) =>
					op("refreshDesk", async () => {
						sprites.release(name);
						await finish(await client.sprite(name).restoreCheckpoint(golden));
						return provision(name);
					}),
				resetDesk: (name, golden) =>
					op("resetDesk", async () => {
						sprites.release(name);
						await finish(await client.sprite(name).restoreCheckpoint(golden));
						// After a restore, a browser's first start reads it from cold storage and takes about 25 seconds. Start
						// both in the background now, without waiting, so the intern's first screenshot doesn't pay for it.
						void client
							.sprite(name)
							.execFile("bash", ["-c", `(setsid nohup sh -c '${WARM_BROWSERS}' >/dev/null 2>&1 &)`])
							.catch(() => {});
						// Nothing here waits for each other, and each is a round trip to the Sprite.
						await Promise.all([
							// Service logs outlive a restore: an intern who creates a service named like an earlier occupant's
							// would read that one's old "ready" lines as their own. Only Postgres and Redis come with the desk.
							client
								.sprite(name)
								.execFile("bash", [
									"-c",
									"cd /.sprite/logs/services && sudo find . -maxdepth 1 -type f ! -name postgres.log ! -name redis.log -delete; true",
								]),
							// Desks set up before demos went public are still private.
							client.updateURLSettings(name, { auth: "public" }),
							// The OpenUI files come from this deploy rather than the checkpoint, so every desk has the current ones.
							client.sprite(name).execFileHTTP(
								"node",
								[
									"-e",
									`const fs = require("fs"); fs.mkdirSync(${JSON.stringify(OPENUI_DIR)}, { recursive: true });
for (const [n, t] of Object.entries(JSON.parse(fs.readFileSync(0, "utf8")))) fs.writeFileSync(${JSON.stringify(OPENUI_DIR)} + "/" + n, t);`,
								],
								{ input: JSON.stringify(openui) },
							),
							...Object.entries(COMMANDS).map(([command, script]) =>
								client
									.sprite(name)
									.execFileHTTP(
										"bash",
										["-c", `sudo tee /usr/local/bin/${command} >/dev/null && sudo chmod +x /usr/local/bin/${command}`],
										{ input: script },
									),
							),
							client.sprite(name).execFileHTTP(
								"node",
								[
									"-e",
									`const fs = require("fs"), path = require("path");
for (const [n, t] of Object.entries(JSON.parse(fs.readFileSync(0, "utf8")))) {
	const file = path.join(${JSON.stringify(SKILLS_DIR)}, n);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, t);
}`,
								],
								{ input: JSON.stringify(FIRECRAWL_SKILLS) },
							),
						]);
					}).pipe(
						// Postgres answers a few seconds after a restore. The intern starts meanwhile instead of waiting for a database
						// most tasks never touch.
						Effect.tap(() =>
							op("postgres", () => until(name, 90, "pg_isready", ["-q"])).pipe(
								Effect.tapError((e) => Effect.logWarning(`Postgres on ${name} did not come back: ${e.message}`)),
								Effect.ignore,
								Effect.forkDetach(),
							),
						),
					),
				createdAt: (name) => op("createdAt", async () => (await client.getSprite(name)).createdAt?.getTime() ?? 0),
				destroy: (name) =>
					op("destroy", async () => {
						sprites.release(name);
						await client.deleteSprite(name).catch((e) => {
							if (!/not.?found|404/i.test(String(e))) throw e;
						});
					}),
				hire: (sprite, instructions, model) =>
					op("hire", async () => {
						const c = await harness.createConversation(
							{
								ownership: { kind: "ownerless" },
								agent: {
									model: model ?? { provider: PROVIDER, modelId: llm.modelId },
									// No turn limit: the 15-minute shift clock is what ends a long run.
									instructions,
								},
								init: async (tx, id) => {
									(await tx.doc(SpriteDoc, id)).name = sprite;
								},
							},
							context,
						);
						return c.id as number;
					}),
				move: (conversationId, sprite) =>
					conversation(conversationId).pipe(
						Effect.flatMap((c) =>
							op("move", () =>
								c.commit(async (tx) => {
									(await tx.doc(SpriteDoc, c.id)).name = sprite;
								}, context),
							),
						),
					),
				work: (conversationId, input, desk) =>
					Effect.gen(function* () {
						const c = yield* conversation(conversationId);
						// The desk stays registered after the run: a reply steered in just after a hand-in can start another
						// turn before HR is waiting for replies, and that turn's say and other HR tools still need it. HR
						// drops it with stopWatches when it fires the intern.
						desks.set(conversationId, desk);
						const answers = op("entries", () => c.entries({}, 30, undefined, context)).pipe(
							Effect.map((page) =>
								page.items
									.filter(AssistantEntry.is)
									.map((e) =>
										((e.model?.[0] as AssistantMessage | undefined)?.content ?? [])
											.map((p) => (p.type === "text" ? p.text : ""))
											.join("")
											.trim(),
									)
									.filter((t) => t.length > 0),
							),
						);
						let settled = yield* op("work", async () => {
							if (input !== undefined)
								return (await c.submit({ type: "input", content: input }, context)).wait(context);
							await c.waitForIdle(context);
							return { status: "done" as const };
						});
						// The model sometimes writes a tool call out as text ("say</arg_value><arg_key>…") and ends its turn,
						// which would leave the requester with nothing. Send it back to make the call properly, twice at most.
						for (let retry = 0; retry < 2 && settled.status === "done"; retry++) {
							const last = (yield* answers)[0];
							if (!last || !LEAKED_CALL.test(last)) break;
							settled = yield* op("work", async () =>
								(
									await c.submit(
										{
											type: "input",
											content:
												"(HR: your last turn wrote a tool call out as text instead of calling the tool, so nothing happened and nobody saw it. Make that call again as a real tool call.)",
										},
										context,
									)
								).wait(context),
							);
						}
						const lastAnswer = (yield* answers).find((t) => !LEAKED_CALL.test(t));
						return {
							ok: settled.status === "done",
							lastAnswer,
							reason: settled.status === "done" ? undefined : String((settled as { reason?: unknown }).reason ?? ""),
						};
					}),
				timeline: (conversationId) => op("timeline", () => stepsOf(conversationId)),
				githubGet: (sprite, path) =>
					op("githubGet", async () => {
						const r = await client
							.sprite(sprite)
							.execFile("node", ["--input-type=module", "-e", GITHUB_GET, path])
							.catch((e: unknown) => {
								const stderr = (e as { stderr?: unknown }).stderr;
								throw new Error(stderr ? String(stderr).trim() : String(e));
							});
						return JSON.parse(String(r.stdout)) as unknown;
					}),
				abort: (conversationId) =>
					Effect.sync(() => stopWatches(conversationId)).pipe(
						Effect.andThen(conversation(conversationId)),
						Effect.flatMap((c) => op("abort", () => c.abort(context))),
					),
				steer: (conversationId, text) =>
					conversation(conversationId).pipe(
						Effect.flatMap((c) =>
							op("steer", () =>
								c.submit(
									{
										type: "input",
										content: text,
										whenBusy: "steer",
										whenIdle: "reject",
									},
									context,
								),
							),
						),
						Effect.as(true),
						Effect.orElseSucceed(() => false),
					),
				brief: (conversationId, instructions) =>
					conversation(conversationId).pipe(
						Effect.flatMap((c) => op("brief", () => c.configure({ instructions, maxTurns: null }, context))),
						Effect.asVoid,
					),
				url: (name) =>
					Effect.tryPromise(() => client.getSprite(name)).pipe(
						Effect.map((info) => info.url),
						Effect.orElseSucceed(() => undefined),
					),
				engineer: (conversationId) =>
					op("engineer", () => harness.snapshot(EngineerDoc, conversationId as ConversationId, context)).pipe(
						Effect.map((doc) => doc?.engineer ?? undefined),
						Effect.orElseSucceed(() => undefined),
					),
				setEngineer: (conversationId, engineer) =>
					conversation(conversationId).pipe(
						Effect.flatMap((c) =>
							op("setEngineer", () =>
								c.commit(async (tx) => {
									(await tx.doc(EngineerDoc, c.id)).engineer = engineer;
								}, context),
							),
						),
					),
				listening: (conversationId) =>
					Effect.sync(() => [...(watches.get(conversationId) ?? [])].some((sub) => sub.running())),
				stopWatches: (conversationId) =>
					Effect.sync(() => {
						stopWatches(conversationId);
						desks.delete(conversationId);
					}),
				fire: (name) => Effect.sync(() => sprites.release(name)),
				diagnose: (name) =>
					op("diagnose", async () => {
						const { stdout, stderr } = await client.sprite(name).execFile("bash", ["-c", DIAGNOSE]);
						return `${stdout}${stderr}`.slice(-4000);
					}),
			});
		}),
	);
}
