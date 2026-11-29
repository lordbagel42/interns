import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	type ConversationId,
	createRegistry,
	defineDoc,
	defineExtension,
	defineTool,
	Harness,
} from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { SpritesClient } from "@fly/sprites";
import { createSpritesExtension, SpritesEnvPool } from "@flydotio/pi-durable-sprites";
import { systemPrompt } from "@openuidev/channels/slack";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { AppConfig } from "./config.ts";
import { searchEmoji } from "./emoji.ts";
import { type Subscription, WATCH_KINDS, type WatchKind, type WatchRequest } from "./github.ts";
import { Llm, PROVIDER } from "./llm.ts";
import type { Mood } from "./persona.ts";
import { describeStep, type Step, statsOf, toSteps } from "./timeline.ts";

const context = BACKGROUND_CONTEXT;

export class OfficeError extends Schema.TaggedError<OfficeError>()("OfficeError", {
	op: Schema.String,
	message: Schema.String,
}) {}

/** Fly would not create a Sprite: the plan's Sprite limit is reached. */
export class NoDesk extends Schema.TaggedError<NoDesk>()("NoDesk", {
	message: Schema.String,
}) {}

/** Installs what a fresh Sprite lacks (Postgres, Redis, a headless browser, ...). Takes about four minutes. */
const PROVISION = readFileSync(new URL("../sprite/provision.sh", import.meta.url), "utf8");

/** Where a desk keeps its OpenUI files: the dashboard server and page, and the guides interns read. */
const OPENUI_DIR = "/home/sprite/.openui";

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

const isSpriteLimit = (e: unknown) => /limited to \d+ sprites|sprite limit/i.test(String(e));

export type HandIn = {
	readonly result: string;
	readonly mood: Mood;
	readonly lastWords: string;
	readonly jobTitle: string;
	/** A promoted employee's view of their standing goal; HR lets them go when it is done or gives no work. */
	readonly goal?: "ongoing" | "done" | "nothing_to_do";
	/** A promoted employee's choice of how long to rest before the next check-in. */
	readonly nextCheckInMinutes?: number;
};

/** One thing a promoted employee does with the triggers that wake them early. */
export type TriggerRequest =
	| { readonly action: "list" }
	| { readonly action: "webhook"; readonly note: string }
	| { readonly action: "keyword"; readonly phrases: string; readonly note: string }
	| { readonly action: "remove"; readonly id: string };

/** One thing a lead employee asks HR to do about staff. */
export type StaffRequest =
	| { readonly action: "list" }
	| { readonly action: "hire"; readonly task: string; readonly team: number; readonly shadow?: string }
	| { readonly action: "promote"; readonly who: string; readonly goal: string }
	| { readonly action: "fire"; readonly who: string };

export type Issue = { readonly title: string; readonly details: string };

/** What a running intern's tools report to HR. Lives in memory: a restart loses it, and HR falls back to the transcript. */
export type Desk = {
	say(text: string): Promise<void>;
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
	/** The team's shared board; resolves to what the intern hears back. Solo interns get a note that they work alone. */
	team(request: TeamRequest): Promise<string>;
	/** A coordinator hires a teammate onto their desk; resolves to what the coordinator hears back. */
	hireTeammate(job: string, count: number): Promise<string>;
	/** A lead's hiring, promoting and firing; resolves to what they hear back. Everyone else is refused. */
	staff(request: StaffRequest): Promise<string>;
	/** A promoted employee's triggers; resolves to what they hear back. Interns are refused. */
	triggers(request: TriggerRequest): Promise<string>;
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
		/** Rolls a desk back to its golden checkpoint, wiping the last occupant's files, and waits until it's usable. */
		resetDesk(sprite: string, golden: string): Effect.Effect<void, OfficeError>;
		/** Deletes a Sprite for good. */
		destroy(sprite: string): Effect.Effect<void, OfficeError>;
		/** Starts a new intern's conversation, working at `sprite`. Returns the conversation ID. */
		hire(sprite: string, instructions: string): Effect.Effect<number, OfficeError>;
		/** Moves an intern's tools to another Sprite, for a rehire at a different desk. */
		move(conversationId: number, sprite: string): Effect.Effect<void, OfficeError>;
		/**
		 * Runs one task to the end. `desk` receives the intern's status lines and hand-in. Without `input`, it rejoins the
		 * run Pi Durable resumed after a restart and waits for it to finish.
		 */
		work(conversationId: number, input: string | undefined, desk: Desk): Effect.Effect<RunOutcome, OfficeError>;
		/** Everything the intern has been told, thought, said and run, oldest first. */
		timeline(conversationId: number): Effect.Effect<ReadonlyArray<Step>, OfficeError>;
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
		/** Stops every GitHub subscription the intern started. */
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
			const { spritesToken, dataDir, claudeToken } = yield* AppConfig;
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

			const say = defineTool({
				name: "say",
				description: `Post one short message in the Slack thread, in your own voice: a status line when you start something slow or hit a snag, or an answer to someone who replied in the thread.`,
				parameters: obj({ text: str() }),
				execute: async (args, api) => {
					const desk = desks.get(api.conversationId);
					if (!desk)
						return {
							output: [
								{
									type: "text",
									text: "Nobody is listening right now; keep working.",
								},
							],
						};
					await desk.say(args.text);
					return { output: [{ type: "text", text: "Posted." }] };
				},
			});

			const emoji = defineTool({
				name: "emoji",
				description:
					"Find a Hack Club Slack emoji with semoji. Every emoji you post must come from this tool. It searches by name, feeling or meaning and returns up to five names as :name:, best first.",
				parameters: obj({
					query: str({
						description: "What the emoji shows or means, in plain words, like: this is fine, tiny cat, salute.",
					}),
					mode: opt(
						oneOf(["hybrid", "keyword", "semantic"], {
							description:
								"hybrid (default) mixes name, keyword and meaning. keyword is the fastest. semantic uses meaning only.",
						}),
					),
				}),
				execute: async (args) => {
					const names = await searchEmoji(args.query, { mode: args.mode ?? "hybrid", limit: 5 });
					if (names.length === 0)
						return {
							output: [
								{
									type: "text" as const,
									text: `semoji found no emoji for "${args.query}". Try other words, or mode keyword.`,
								},
							],
						};
					return { output: [{ type: "text" as const, text: names.map((name) => `:${name}:`).join(" ") }] };
				},
			});

			const handIn = defineTool({
				name: "hand_in",
				description:
					"Hand in your work. Call exactly once, when the task is done or you have given up. This ends your shift.",
				parameters: obj({
					result: str({
						description:
							"The deliverable, in Slack mrkdwn, written in ASD-STE100 Simplified Technical English unless someone asked for another style. Correct and useful; under ~2500 characters. HR posts it in the thread as your message: don't restate what you already said with say or in your text; leave it empty if that already answered them.",
					}),
					mood: oneOf(["smug", "fine", "panicking", "failed"], {
						description: "smug if it was easy, fine if normal, panicking if it was hard, failed if you could not do it",
					}),
					last_words: str({
						description:
							"One short in-character line as security walks you out, drawn from your own quirk and this task. Fresh: not a gag from the thread or from earlier interns.",
					}),
					job_title: str({
						description:
							"A 3 to 7 word public job title for what you did, with no names, secrets or private details, e.g. 'Summarized a design thread'.",
					}),
					goal_status: opt(
						oneOf(["ongoing", "done", "nothing_to_do"], {
							description:
								"Promoted employees only. ongoing: more work later. done: the standing goal is complete. nothing_to_do: the goal gives you no work and will not (it is unclear, or gone). HR lets you go on done or nothing_to_do.",
						}),
					),
					next_check_in_minutes: opt(
						int({
							description:
								"Promoted employees only. How long to rest before your next check-in, 5 to 1440. Pick it for what comes next (sooner when you wait on a CI run, later when nothing will change). Leave it out for your usual interval.",
						}),
					),
				}),
				execute: async (args, api) => {
					desks.get(api.conversationId)?.handIn({
						result: args.result,
						mood: args.mood as Mood,
						lastWords: args.last_words,
						jobTitle: args.job_title,
						goal: args.goal_status as HandIn["goal"],
						nextCheckInMinutes: args.next_check_in_minutes,
					});
					return {
						output: [{ type: "text", text: "Handed in. Please return your lanyard." }],
						control: { terminate: true },
					};
				},
			});

			const reportIssue = defineTool({
				name: "report_issue",
				description:
					"Report a problem with your own setup to the people who run Intern HR, so they can fix it: your computer (a tool that won't install or is missing, the network, disk, setup that never finishes), one of your tools misbehaving, or anything else in how this internship works that got in your way. Not for bugs in the code you were asked to work on; those go in your hand-in. HR attaches your computer's status automatically. Your shift keeps going afterwards.",
				parameters: obj({
					title: str({ description: "One line naming the problem, e.g. 'apt-get install hangs on ports.ubuntu.com'." }),
					details: str({
						description:
							"What you were doing, what you expected, what happened instead, the exact commands and error output, and what you already tried.",
					}),
				}),
				execute: async (args, api) => {
					const id = await desks
						.get(api.conversationId)
						?.report({ title: args.title, details: args.details })
						.catch(() => undefined);
					return {
						output: [
							{
								type: "text",
								text: id
									? `Reported as ${id}. The maintainers will look into it; work around it if you can, and mention it in your hand-in if it blocked you.`
									: "The report could not be sent. Mention the problem in your hand-in instead.",
							},
						],
					};
				},
			});

			const shareFile = defineTool({
				name: "share_file",
				description:
					"Post a file from your computer in the Slack thread, such as a screenshot (PNG/JPEG show inline), a short video, a PDF or a log. This is how you show people images: don't upload them to outside hosts. Up to 20 MB. Your shift keeps going afterwards.",
				parameters: obj({
					path: str({ description: "Absolute path of the file on your computer, e.g. /home/sprite/root-page.png." }),
					comment: str({
						description: "One short line to go with it, in your own voice, e.g. 'here's the home page'.",
					}),
				}),
				execute: async (args, api) => {
					const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });
					const desk = desks.get(api.conversationId);
					if (!desk || !api.env) return reply("Nobody is listening right now; mention the file in your hand-in.");
					const file = await api.env.readBinaryFile(args.path, context);
					if (!file.ok) return reply(`Could not read ${args.path}: ${JSON.stringify(file.error)}`);
					if (file.value.byteLength > 20 * 1024 * 1024)
						return reply(`${args.path} is over 20 MB; shrink or compress it (e.g. ffmpeg, magick) and try again.`);
					return desk.share(basename(args.path), file.value, args.comment).then(
						() => reply("Posted in the thread."),
						(e: unknown) => reply(`Slack refused the file (${String(e)}). Describe it in your hand-in instead.`),
					);
				},
			});

			const card = defineTool({
				name: "card",
				description: `Post an interactive Slack card in the thread, written in OpenUI Lang: headers, field grids, tables, charts, buttons, selects and forms that update in place when people use them. Use it when structure beats prose (a comparison, a status board, a chart, choices to click through). Read ${OPENUI_DIR}/slack-cards.md before your first card. If the program has errors, nothing is posted and you get them back to fix.`,
				parameters: obj({
					program: str({ description: "The OpenUI Lang program, starting with root = Root([...])." }),
				}),
				execute: async (args, api) => {
					const desk = desks.get(api.conversationId);
					const text = desk ? await desk.card(args.program) : "Nobody is listening right now; keep working.";
					return { output: [{ type: "text", text }] };
				},
			});

			const recall = defineTool({
				name: "recall",
				description:
					"Ask HR's memory about the people in this thread and past internships: what someone prefers, what they asked interns for before, how an earlier intern solved something. It only knows what was said to and by interns, not all of Slack. Ask one plain question.",
				parameters: obj({
					question: str({
						description:
							"e.g. 'What does raygen like in a demo?' or 'Has an intern set up Postgres for Parker before?'",
					}),
				}),
				execute: async (args, api) => {
					const answer = await desks
						.get(api.conversationId)
						?.recall(args.question)
						.catch(() => undefined);
					return { output: [{ type: "text", text: answer ?? "HR doesn't remember anything about that." }] };
				},
			});

			/** Everything a conversation has been told, thought, said and run, oldest first. */
			const stepsOf = async (conversationId: number) => {
				const c = await harness.conversation(conversationId as ConversationId, context);
				if (!c) throw new Error(`no conversation ${conversationId}`);
				// Pages come newest first; a shift is a few hundred entries at most.
				const newestFirst = [];
				let cursor: Parameters<typeof c.entries>[2];
				do {
					const page = await c.entries({}, 200, cursor, context);
					newestFirst.push(...page.items);
					cursor = page.next;
				} while (cursor !== undefined && newestFirst.length < 2000);
				return toSteps(newestFirst.reverse());
			};

			const myStats = defineTool({
				name: "my_stats",
				description:
					"Look at yourself: which model is serving you, tokens used and tokens per second, response times, cost, your tool calls and errors, how long you've been on the clock and how much of the shift is left, and your computer's health. Use it when someone asks about you, or to check your own speed and budget.",
				parameters: obj({}),
				execute: async (_args, api) => {
					const steps = await stepsOf(api.conversationId);
					const hr = await desks
						.get(api.conversationId)
						?.whoami()
						.catch(() => undefined);
					return {
						output: [{ type: "text", text: `${hr ?? "HR has nothing on file right now."}\n\n${statsOf(steps)}` }],
					};
				},
			});

			const myHistory = defineTool({
				name: "my_history",
				description:
					"Read your own session history as it's stored: every message you were given, your thinking and replies, and each tool call with its arguments, result and duration, across all your shifts. Newest last. Use it to check what you actually did or were told earlier, especially after a rehire or a restart.",
				parameters: obj({
					back: opt(
						int({ description: "How many steps back from the newest to start at; 0 (default) ends at the newest." }),
					),
					count: opt(int({ description: "How many steps to return, 1 to 100 (default 30)." })),
				}),
				execute: async (args, api) => {
					const steps = await stepsOf(api.conversationId);
					const count = Math.min(100, Math.max(1, args.count ?? 30));
					const end = Math.max(0, steps.length - Math.max(0, args.back ?? 0));
					const page = steps.slice(Math.max(0, end - count), end);
					const header = `Steps ${end - page.length + 1}-${end} of ${steps.length}.`;
					return { output: [{ type: "text", text: [header, ...page.map(describeStep)].join("\n") }] };
				},
			});

			const watchGithub = defineTool({
				name: "github_watch",
				description: `Listen for new GitHub events in a repo and get each one as a [GitHub] message between your tool calls: new comments on issues and pull requests, new or updated issues, new or updated pull requests. Read-only and polled every ${"15"} seconds; no webhook and no token on your computer. While a subscription is running your shift clock waits for it instead of ending your turn, so waiting for a comment isn't wasted time. It lasts until you call github_unwatch, until it runs out, or until you're fired.`,
				parameters: obj({
					repo: str({ description: "owner/repo, e.g. lordbagel42/interns. A github.com URL works too." }),
					kinds: opt(
						str({
							description: "Comma-separated: comments, issues, pulls. Default: comments.",
						}),
					),
					author: opt(
						str({
							description: "Only events made by this GitHub login, e.g. raygen. Default: anyone.",
						}),
					),
					seconds: opt(int({ description: "How long to listen, 15 to 600 seconds. Default: 300." })),
				}),
				execute: async (args, api) => {
					const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });
					const aliases: Record<string, WatchKind> = {
						comment: "comments",
						comments: "comments",
						issue: "issues",
						issues: "issues",
						pr: "pulls",
						prs: "pulls",
						pull: "pulls",
						pulls: "pulls",
					};
					const asked = (args.kinds ?? "comments")
						.split(",")
						.map((k) => k.trim().toLowerCase())
						.filter((k) => k.length > 0);
					const kinds = WATCH_KINDS.filter((kind) => asked.some((a) => aliases[a] === kind));
					if (kinds.length === 0)
						return reply(`I don't know those events ("${args.kinds}"). Use some of: ${WATCH_KINDS.join(", ")}.`);
					const desk = desks.get(api.conversationId);
					if (!desk) return reply("Nobody is listening right now; keep working.");
					const started = await desk
						.watch({ repo: args.repo, kinds, author: args.author, seconds: args.seconds ?? 300 })
						.then(
							(value) => ({ ok: true as const, value }),
							(e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }),
						);
					if (started.ok) {
						const running = watches.get(api.conversationId) ?? new Set<Subscription>();
						running.add(started.value);
						watches.set(api.conversationId, running);
					}
					return started.ok
						? reply(
								`Watching ${started.value.repo} for new ${kinds.join(", ")}. Each event arrives as a [GitHub] message between your tool calls.`,
							)
						: reply(`Couldn't subscribe: ${started.error}`);
				},
			});

			const watchStop = defineTool({
				name: "github_unwatch",
				description:
					"Stop every GitHub subscription you started. Handing in stops them anyway; use this when you've seen the event you were waiting for.",
				parameters: obj({}),
				execute: async (_args, api) => {
					const stopped = stopWatches(api.conversationId);
					return {
						output: [
							{
								type: "text",
								text: stopped === 0 ? "You had no subscriptions running." : `Stopped ${stopped} subscription(s).`,
							},
						],
					};
				},
			});

			const onBoard = async (conversationId: number, request: TeamRequest) =>
				(await desks
					.get(conversationId)
					?.team(request)
					.catch((e: unknown) => `The board refused that: ${e instanceof Error ? e.message : String(e)}`)) ??
				"Nobody is listening right now; keep working.";

			const teamMessage = defineTool({
				name: "team_message",
				description:
					"Send a message to your teammates when you work on a team: what you are doing, what you changed, what you need. It goes on the team's board and to every teammate who is working. Your teammates' messages reach you as \"[Team] Name: ...\".",
				parameters: obj({ text: str({ description: "The message, in STE." }) }),
				execute: async (args, api) => ({
					output: [{ type: "text", text: await onBoard(api.conversationId, { action: "message", text: args.text }) }],
				}),
			});

			const teamTasks = defineTool({
				name: "team_tasks",
				description:
					"Your team's shared task list on the board. list: every task with its state and holder, and the latest team messages. add: put a new task on the list. claim: take a task before you start it. done: finish a task you hold, with a short result. release: give a task you hold back.",
				parameters: obj({
					action: oneOf(["list", "add", "claim", "done", "release"]),
					text: opt(str({ description: "For add: what the task is, in one sentence." })),
					id: opt(str({ description: "For claim, done and release: the task's ID from list or add." })),
					result: opt(str({ description: "For done: what you did and where it is (files, branch, URL)." })),
				}),
				execute: async (args, api) => {
					const say = (text: string) => ({ output: [{ type: "text" as const, text }] });
					const { action } = args;
					if (action === "list") return say(await onBoard(api.conversationId, { action }));
					if (action === "add")
						return args.text
							? say(await onBoard(api.conversationId, { action, text: args.text }))
							: say("add needs text.");
					if (!args.id) return say(`${action} needs the task's id.`);
					if (action === "done")
						return say(await onBoard(api.conversationId, { action, id: args.id, result: args.result ?? "" }));
					return say(await onBoard(api.conversationId, { action, id: args.id }));
				},
			});

			const hireTeammate = defineTool({
				name: "hire_teammate",
				description:
					"Coordinators only: hire more interns onto your team. They join your computer at once and work on the job you give them while you keep working. Hire someone only for a part that can run at the same time as other work.",
				parameters: obj({
					job: str({
						description:
							"Their part of the task, in STE: what to do, where to work (directory, branch, port), the team_tasks ID, and what to hand back.",
					}),
					count: opt(
						int({
							description:
								"How many interns to hire for this same job, each in their own directory or with their own share of it. Default 1, at most 100 per call.",
						}),
					),
				}),
				execute: async (args, api) => {
					const text =
						(await desks
							.get(api.conversationId)
							?.hireTeammate(args.job, args.count ?? 1)
							.catch(() => undefined)) ?? "HR could not hire a teammate just now. Do that part yourself.";
					return { output: [{ type: "text", text }] };
				},
			});

			/** The senior engineer: Claude, reached with a Claude Code token. It reads only what the intern sends it. */
			const askSenior = async (question: string, context: string, big: boolean) => {
				if (Option.isNone(claudeToken)) return "No senior engineer is in the office today. Solve it yourself.";
				const res = await fetch("https://api.anthropic.com/v1/messages", {
					method: "POST",
					headers: {
						authorization: `Bearer ${Redacted.value(claudeToken.value)}`,
						"anthropic-version": "2023-06-01",
						"anthropic-beta": "oauth-2025-04-20",
						"content-type": "application/json",
					},
					body: JSON.stringify({
						model: big ? "claude-opus-5-5" : "claude-sonnet-5-5",
						max_tokens: 4000,
						// Claude Code tokens only work for requests that identify as Claude Code.
						system: [
							{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
							{
								type: "text",
								text: "Here you are the senior engineer at Hack Club's Intern HR. An AI intern who works on a Linux computer asks you for help. You cannot run commands or see their files: you see only what they send. Give a direct, correct answer: the cause, the fix, and the exact commands or code. If you need more information, say exactly what to check. Write in ASD-STE100 Simplified Technical English.",
							},
						],
						messages: [{ role: "user", content: `${question}\n\n${context}`.trim() }],
					}),
					signal: AbortSignal.timeout(180_000),
				});
				const body = (await res.json().catch(() => ({}))) as {
					content?: Array<{ type: string; text?: string }>;
					error?: { message?: string };
				};
				if (!res.ok)
					return `The senior engineer is unavailable (${res.status}: ${body.error?.message ?? "no reason"}). Solve it yourself.`;
				return (
					body.content?.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join("\n") ||
					"The senior engineer said nothing."
				);
			};

			const seniorEngineer = defineTool({
				name: "ask_senior_engineer",
				description:
					"Ask the senior engineer (Claude) for help when you are stuck: a bug you cannot find, an error you do not understand, a design you are not sure about. They cannot see your computer, so include the code, the exact errors and what you tried. Ask after you try it yourself, not first. Set big to true only for a big, hard problem (a deep bug across many files, an architecture decision); it costs much more.",
				parameters: obj({
					question: str({ description: "What you need to know, in one or two sentences." }),
					context: str({ description: "The relevant code, commands, exact error output and what you tried." }),
					big: opt(bool({ description: "True only for a big, hard problem. It goes to a stronger, slower model." })),
				}),
				execute: async (args) => ({
					output: [
						{
							type: "text",
							text: await askSenior(args.question, args.context, args.big === true).catch(
								(e: unknown) => `The senior engineer did not answer (${String(e)}). Solve it yourself.`,
							),
						},
					],
				}),
			});

			const triggers = defineTool({
				name: "triggers",
				description:
					"Promoted employees only: things that wake you before your next check-in. list: your triggers. webhook: make a secret URL; any POST to it wakes you with what was sent (give it to a GitHub repo webhook through the gateway, or to any service that can POST). keyword: wake when someone in the channel writes one of these phrases. remove: delete a trigger by its ID.",
				parameters: obj({
					action: oneOf(["list", "webhook", "keyword", "remove"]),
					note: opt(str({ description: "For webhook and keyword: what it is for, e.g. 'CI runs on main'." })),
					phrases: opt(str({ description: "For keyword: comma-separated phrases, e.g. 'deploy, outage, is down'." })),
					id: opt(str({ description: "For remove: the trigger's ID from list." })),
				}),
				execute: async (args, api) => {
					const say = (text: string) => ({ output: [{ type: "text" as const, text }] });
					const desk = desks.get(api.conversationId);
					if (!desk) return say("Nobody is listening right now; keep working.");
					const { action } = args;
					if (action === "list") return say(await desk.triggers({ action }));
					if (action === "remove")
						return args.id ? say(await desk.triggers({ action, id: args.id })) : say("remove needs an id.");
					if (!args.note) return say(`${action} needs a note.`);
					if (action === "webhook") return say(await desk.triggers({ action, note: args.note }));
					return args.phrases
						? say(await desk.triggers({ action, phrases: args.phrases, note: args.note }))
						: say("keyword needs phrases.");
				},
			});

			const staff = defineTool({
				name: "staff",
				description:
					"Lead employees only: manage interns. list: every intern on the clock or promoted, with their threads. hire: post a new requisition in your channel, and HR hires an intern (or a team of up to 3) for the task in its own thread. With shadow, the intern instead shadows a regular employee: they work in that employee's thread, at that employee's computer, with the employee's goal and notes as context. promote: make a former intern a regular employee with a standing goal. fire: let an intern or a regular employee go now.",
				parameters: obj({
					action: oneOf(["list", "hire", "promote", "fire"]),
					task: opt(
						str({ description: "For hire: the task, complete enough for someone who has not seen your thread." }),
					),
					team: opt(int({ description: "For hire: how many interns work on it together, 1 to 3 (default 1)." })),
					shadow: opt(
						str({ description: "For hire: a regular employee's number or name, for an intern who shadows them." }),
					),
					who: opt(str({ description: "For promote and fire: the intern's number (like 12) or name." })),
					goal: opt(str({ description: "For promote: the standing goal they work toward." })),
				}),
				execute: async (args, api) => {
					const say = (text: string) => ({ output: [{ type: "text" as const, text }] });
					const desk = desks.get(api.conversationId);
					if (!desk) return say("Nobody is listening right now; keep working.");
					const { action } = args;
					if (action === "list") return say(await desk.staff({ action }));
					if (action === "hire")
						return args.task
							? say(await desk.staff({ action, task: args.task, team: args.team ?? 1, shadow: args.shadow }))
							: say("hire needs a task.");
					if (!args.who) return say(`${action} needs who.`);
					if (action === "promote")
						return args.goal
							? say(await desk.staff({ action, who: args.who, goal: args.goal }))
							: say("promote needs a goal.");
					return say(await desk.staff({ action, who: args.who }));
				},
			});

			const registry = createRegistry();
			registry.install(CodingTools);
			registry.install(createSpritesExtension());
			registry.install(
				defineExtension({
					name: "intern",
					tools: [
						say,
						emoji,
						shareFile,
						handIn,
						reportIssue,
						myStats,
						myHistory,
						card,
						recall,
						teamMessage,
						teamTasks,
						hireTeammate,
						seniorEngineer,
						watchGithub,
						watchStop,
						staff,
						triggers,
					],
				}),
			);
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

			return Office.of({
				setUpDesk: (name) =>
					Effect.tryPromise({
						try: async () => {
							await client.deleteSprite(name).catch(() => {});
							await client.createSprite(name);
							const sprite = client.sprite(name);
							await sprite.execFileHTTP(
								"bash",
								[
									"-c",
									"cat > /tmp/provision.sh && chmod +x /tmp/provision.sh && (setsid nohup /tmp/provision.sh > /tmp/provision.log 2>&1 &)",
								],
								{ input: PROVISION },
							);
							await until(name, 900, "test", ["-f", "/home/sprite/.intern-ready"]);
							// Demos are for the Slack thread, so anyone with the link may open them.
							await sprite.updateURLSettings({ auth: "public" });
							await (await sprite.createCheckpoint("golden")).processAll(() => {});
							const golden = (await sprite.listCheckpoints()).find((c) => c.comment === "golden");
							if (!golden) throw new Error(`${name}: golden checkpoint missing`);
							return golden.id;
						},
						catch: (e) =>
							isSpriteLimit(e)
								? new NoDesk({ message: String(e) })
								: new OfficeError({ op: "setUpDesk", message: String(e) }),
					}),
				resetDesk: (name, golden) =>
					op("resetDesk", async () => {
						sprites.release(name);
						await (await client.sprite(name).restoreCheckpoint(golden)).processAll(() => {});
						// Desks set up before demos went public are still private.
						await client.updateURLSettings(name, { auth: "public" });
						await until(name, 90, "pg_isready", ["-q"]);
						// The OpenUI files come from this deploy rather than the checkpoint, so every desk has the current ones.
						await client.sprite(name).execFileHTTP(
							"node",
							[
								"-e",
								`const fs = require("fs"); fs.mkdirSync(${JSON.stringify(OPENUI_DIR)}, { recursive: true });
for (const [n, t] of Object.entries(JSON.parse(fs.readFileSync(0, "utf8")))) fs.writeFileSync(${JSON.stringify(OPENUI_DIR)} + "/" + n, t);`,
							],
							{ input: JSON.stringify(openui) },
						);
					}),
				destroy: (name) =>
					op("destroy", async () => {
						sprites.release(name);
						await client.deleteSprite(name).catch((e) => {
							if (!/not.?found|404/i.test(String(e))) throw e;
						});
					}),
				hire: (sprite, instructions) =>
					op("hire", async () => {
						const c = await harness.createConversation(
							{
								ownership: { kind: "ownerless" },
								agent: {
									model: { provider: PROVIDER, modelId: llm.modelId },
									instructions,
									maxTurns: 40,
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
						desks.set(conversationId, desk);
						const settled = yield* op("work", async () => {
							if (input !== undefined)
								return (await c.submit({ type: "input", content: input }, context)).wait(context);
							await c.waitForIdle(context);
							return { status: "done" as const };
						});
						const page = yield* op("entries", () => c.entries({}, 30, undefined, context));
						const lastAnswer = page.items
							.filter(AssistantEntry.is)
							.map((e) =>
								((e.model?.[0] as AssistantMessage | undefined)?.content ?? [])
									.map((p) => (p.type === "text" ? p.text : ""))
									.join("")
									.trim(),
							)
							.find((t) => t.length > 0);
						return {
							ok: settled.status === "done",
							lastAnswer,
							reason: settled.status === "done" ? undefined : String((settled as { reason?: unknown }).reason ?? ""),
						};
					}).pipe(
						// Subscriptions outlive a run: an intern who handed in still hears from GitHub while they linger, and
						// one who is waiting keeps their shift clock going. HR stops them when it fires them.
						Effect.ensuring(Effect.sync(() => desks.delete(conversationId))),
					),
				timeline: (conversationId) =>
					conversation(conversationId).pipe(
						Effect.flatMap((c) =>
							op("timeline", async () => {
								// Pages come newest first; a shift is a few hundred entries at most.
								const newestFirst = [];
								let cursor: Parameters<typeof c.entries>[2];
								do {
									const page = await c.entries({}, 200, cursor, context);
									newestFirst.push(...page.items);
									cursor = page.next;
								} while (cursor !== undefined && newestFirst.length < 2000);
								return toSteps(newestFirst.reverse());
							}),
						),
					),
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
						Effect.flatMap((c) => op("brief", () => c.configure({ instructions }, context))),
						Effect.asVoid,
					),
				url: (name) =>
					Effect.tryPromise(() => client.getSprite(name)).pipe(
						Effect.map((info) => info.url),
						Effect.orElseSucceed(() => undefined),
					),
				listening: (conversationId) =>
					Effect.sync(() => [...(watches.get(conversationId) ?? [])].some((sub) => sub.running())),
				stopWatches: (conversationId) => Effect.sync(() => void stopWatches(conversationId)),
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
