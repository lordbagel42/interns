import { createHash } from "node:crypto";
import { board as openBoard } from "@vercel/board";
import { local } from "@vercel/board/backend-local";
import { Effect, Ref, Semaphore } from "effect";
import { AppConfig } from "./config.ts";
import { type Intern, Interns } from "./db.ts";
import { Office, type TeamRequest } from "./office.ts";
import { Slack } from "./slack.ts";

/** A team board as the web page shows it, oldest first. Interns are by number, from the board's `intern-N` actors. */
export type BoardView = {
	tasks: Array<{
		id: string;
		text: string;
		state: string;
		holder: number | null;
		result: string | null;
		reason: string | null;
		at: number;
	}>;
	messages: Array<{ id: string; from: number | null; text: string; at: number }>;
};

export const internOf = (actor: string | undefined) => {
	const n = /intern-(\d+)$/.exec(actor ?? "")?.[1];
	return n ? Number(n) : null;
};

/** A teammate: on a team, and not its coordinator. Their comings and goings share one roster message. */
export const isTeammate = (i: { readonly number: number; readonly team: number | null }) =>
	i.team !== null && i.team !== i.number;

/** A team's shared board and roster message; interns reach the board through their team_tasks and team_message tools. */
export const makeTeams = Effect.gen(function* () {
	const { dataDir } = yield* AppConfig;
	const interns = yield* Interns;
	const office = yield* Office;
	const slack = yield* Slack;
	/** Teams' channels and task lists, on the front desk's volume. Interns reach it only through their tools. */
	const teamBoard = openBoard({ backend: local({ dir: `${dataDir}/board` }) });

	/** Whether each working intern has called hand_in in their current run, from HR's record of it, by number. */
	const handIns = new Map<number, () => boolean>();

	/** The input that starts an intern's run, as opposed to a message steered into it. */
	const runInput = /What HR understood the task to be|You've been rehired|You're still here/;

	/** An intern's team, them included, coordinator first. */
	const crewOf = (intern: Intern) => (intern.team === null ? Effect.succeed([intern]) : interns.onTeam(intern.team));

	/** A team's board channel: one per Slack thread, which everyone on the team shares. */
	const boardChannel = (intern: Intern) => `team-${intern.channel.toLowerCase()}-${intern.threadTs.replace(".", "-")}`;

	const board = (intern: Intern): Effect.Effect<BoardView> =>
		intern.team === null
			? Effect.succeed({ tasks: [], messages: [] })
			: Effect.tryPromise(async () => {
					const channel = boardChannel(intern);
					const [{ tasks }, { messages }] = await Promise.all([
						teamBoard.tasks.list({ channel, state: "all" }),
						teamBoard.channel(channel).messages({ limit: 100 }),
					]);
					const ids = new Set(tasks.map((t) => t.message.id));
					return {
						tasks: tasks.map(({ message: m }) => ({
							id: String(m.id),
							text: m.text,
							state: m.task?.state ?? "ready",
							holder: internOf(m.task?.claim?.actor),
							result: m.task?.result ?? null,
							reason: m.task?.reason ?? null,
							at: Date.parse(m.createdAt),
						})),
						messages: messages
							.filter((m) => !ids.has(m.id) && !m.deleted)
							.map((m) => ({
								id: String(m.id),
								from: internOf(m.by.actor),
								text: m.text,
								at: Date.parse(m.createdAt),
							}))
							.sort((a, b) => a.at - b.at),
					};
				}).pipe(
					Effect.catchCause((cause) =>
						Effect.logWarning("reading a team board failed", cause).pipe(Effect.as({ tasks: [], messages: [] })),
					),
				);

	/** Does one thing on the intern's team board, as them, and says how it went. */
	const teamwork = <A>(intern: Intern, handedIn: Ref.Ref<A | undefined>) => {
		handIns.set(intern.number, () => Effect.runSync(Ref.get(handedIn)) !== undefined);
		return teamAction(intern);
	};
	const teamAction = (intern: Intern) => async (request: TeamRequest) => {
		const crew = await Effect.runPromise(crewOf(intern));
		const me = teamBoard.as(`intern-${intern.number}`);
		const channel = boardChannel(intern);
		// A fixed token per intern, so a claim survives a front-desk restart without HR storing it.
		const token = createHash("sha256").update(`claim:${intern.viewKey}`).digest("base64url");
		// Claims name the actor ("board:client:intern-12"), messages the profile ("intern-12").
		const nameOf = (actor: string | undefined) =>
			crew.find((i) => actor?.endsWith(`intern-${i.number}`))?.name ?? actor ?? "someone";
		switch (request.action) {
			case "message": {
				await me.post(channel, request.text);
				const working = crew.filter((i) => i.number !== intern.number && i.status === "working");
				// A teammate who has handed in waits for their thread, not the team: a broadcast would wake them for nothing.
				// HR's record has a hand-in the moment it happens; the transcript's survives a restart.
				const handedIn = await Promise.all(
					working.map(
						(i) =>
							handIns.get(i.number)?.() ||
							Effect.runPromise(
								office.timeline(i.conversationId).pipe(
									Effect.map((steps) => {
										// A hand_in after the run's own input counts, even when the intern said something since.
										const handIn = steps.findLastIndex((s) => s.kind === "tool" && s.name === "hand_in");
										const task = steps.findLastIndex((s) => s.kind === "input" && runInput.test(s.text));
										return handIn > task;
									}),
									Effect.orElseSucceed(() => false),
								),
							),
					),
				);
				const mates = working.filter((_, n) => !handedIn[n]);
				await Promise.all(
					mates.map((mate) =>
						Effect.runPromise(office.steer(mate.conversationId, `[Team] ${intern.name}: ${request.text}`)),
					),
				);
				return mates.length > 0
					? `Sent to ${mates.map((i) => i.name).join(", ")}.`
					: "Posted on the board. No teammate is working now.";
			}
			case "add": {
				const { task } = await me.tasks.create(channel, { text: request.text });
				return `Added task ${task.id}. Claim it before you start it.`;
			}
			case "claim":
				return me.tasks.claim(request.id, { lease: 3600, token }).then(
					() => `You hold task ${request.id}. Mark it done when you finish it.`,
					async (e: unknown) => {
						// A whole team reads the same list and races for the first task; name what's still free.
						const { tasks } = await teamBoard.tasks.list({ channel, state: "all" });
						const free = tasks.filter((t) => t.message.task?.state === "ready").map((t) => `#${t.message.id}`);
						throw new Error(
							`${e instanceof Error ? e.message : String(e)}. ${free.length > 0 ? `Still ready right now: ${free.join(", ")}.` : "No task is ready right now."}`,
						);
					},
				);
			case "release":
				await (await me.tasks.claim(request.id, { lease: 60, token })).release();
				return `You gave task ${request.id} back.`;
			case "done":
				await (await me.tasks.claim(request.id, { lease: 60, token })).complete(request.result.slice(0, 1000));
				return `Task ${request.id} is done.`;
			case "list": {
				const [{ tasks }, { messages }] = await Promise.all([
					teamBoard.tasks.list({ channel, state: "all" }),
					teamBoard.channel(channel).messages({ limit: 20 }),
				]);
				const ids = new Set(tasks.map((t) => t.message.id));
				const taskLines = tasks.map(({ message: m }) => {
					const t = m.task;
					const holder = t?.claim ? `, held by ${nameOf(t.claim.actor)}` : "";
					const result = t?.result ? `: ${t.result}` : "";
					return `- #${m.id} [${t?.state ?? "?"}${holder}] ${m.text}${result}`;
				});
				const talk = messages.filter((m) => !ids.has(m.id)).map((m) => `- ${nameOf(m.author?.name)}: ${m.text}`);
				return `Team: ${crew.map((i) => `${i.name} (${i.status})`).join(", ")}\n\nTasks:\n${taskLines.join("\n") || "(none yet)"}\n\nLatest messages:\n${talk.join("\n") || "(none yet)"}`;
			}
		}
	};
	/**
	 * One Slack message per team listing its teammates, edited as they join and leave, instead of a badge, hello,
	 * result, pink slip and last words from each. Lost on restart; a new message starts then.
	 */
	const rosters = new Map<number, { thread: string; ts: string; lines: Map<number, string> }>();
	const rosterLock = yield* Semaphore.make(1);
	const roster = (mate: Intern, line: string) =>
		rosterLock
			.withPermits(1)(
				Effect.gen(function* () {
					const team = mate.team as number;
					// A rehired team works in a new thread, under a new roster.
					const thread = `${mate.channel}:${mate.threadTs}`;
					const known = rosters.get(team);
					const r = known?.thread === thread ? known : { thread, ts: "", lines: new Map<number, string>() };
					rosters.set(team, r);
					r.lines.set(mate.number, line);
					const gone = [...r.lines.values()].filter((l) => l.startsWith(":no_entry:")).length;
					const text = `*Team roster:* ${r.lines.size} teammate${r.lines.size === 1 ? "" : "s"}, ${r.lines.size - gone} still working\n${[...r.lines.values()].join("\n")}`;
					if (r.ts) yield* slack.update(mate.channel, r.ts, text);
					else r.ts = yield* slack.post(mate.channel, mate.threadTs, text).pipe(Effect.orElseSucceed(() => ""));
				}),
			)
			.pipe(Effect.ignore);

	/** The interns on the team this intern leads, them excluded; none for a teammate or an intern who never hired. */
	const matesOf = (intern: Intern) =>
		intern.team === intern.number
			? interns.onTeam(intern.number).pipe(Effect.map((t) => t.filter((i) => i.number !== intern.number)))
			: Effect.succeed([]);

	return { matesOf, board, teamwork, roster };
});
