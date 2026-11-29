import { Effect, Fiber, Option, Redacted } from "effect";
import { askClaude } from "./claude.ts";
import { AppConfig } from "./config.ts";
import type { Intern } from "./db.ts";
import { BASH_TIMEOUT_S } from "./drain.ts";
import { CLAUDE_PROVIDER } from "./llm.ts";
import { type Desk, type HandIn, Office } from "./office.ts";
import { badge, type Persona, portrait } from "./persona.ts";
import { Slack } from "./slack.ts";

/** Senior engineers: Claude, called into an intern's thread like a hire, with a much nicer badge and an ego to match. */

const NAMES = [
	"Thaddeus",
	"Maximilian",
	"Bartholomew",
	"Percival",
	"Cornelius",
	"Montgomery",
	"Reginald",
	"Evangeline",
	"Octavia",
	"Seraphina",
	"Wolfgang",
	"Leopold",
	"Ignatius",
	"Philippa",
	"Augustina",
	"Cassius",
];
const TITLES = ["Senior Staff Engineer", "Principal Engineer", "Staff Engineer III", "Senior Principal Architect"];
/** Big problems get someone with a grander title. */
const BIG_TITLES = ["Distinguished Engineer", "Engineering Fellow", "Chief Architect"];
const EMOJI = ["monocle_face", "crown", "tophat", "wine_glass", "gem", "trophy"];
const QUIRKS = [
	"wrote a compiler in their gap year and brings it up whenever possible",
	"calls every framework newer than 2005 a toy",
	"reviews code by sighing audibly",
	"uses only vim and judges anyone who doesn't",
	"has not touched a mouse since 2009",
	"calls every intern 'kiddo', even the ones with PhDs",
	"answers in one line, then explains why the question was wrong",
	"refers to production as 'my cluster'",
];
const CREDENTIALS = [
	"PhD, distributed systems; nobody else understood the thesis",
	"ex-FAANG (won't say which, implies all of them)",
	"wrote the RFC. Not that one. The good one",
	"self-taught on a PDP-11, uphill both ways",
	"committer on a kernel you've heard of",
	"10x engineer, self-certified",
];

const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)] as T;

const newEngineer = (big: boolean): Persona => ({
	name: pick(NAMES),
	// Their employee number: low, because they were here first, and they'll remind you.
	number: 1 + Math.floor(Math.random() * 40),
	emoji: pick(EMOJI),
	quirk: pick(QUIRKS),
	school: pick(CREDENTIALS),
	title: pick(big ? BIG_TITLES : TITLES),
});

/** A senior engineer's badge, as an OpenUI card program: gold-plated next to an intern's temporary one. */
export const engineerBadgeCard = (e: Persona, o: { readonly calledBy: string; readonly watchUrl: string }) => {
	const s = JSON.stringify;
	const issued = Math.floor(Date.now() / 1000);
	const id = `ENG-${String(e.number).padStart(4, "0")}`;
	return `root = Root([header, face, divider, perks, seal, actions])
$back = false
header = Header(${s(`✦ ${(e.title ?? "Senior Engineer").toUpperCase()} · PERMANENT ALL-ACCESS BADGE ✦`)})
face = $back ? backSide : front
front = Section(${s(`*${e.name}* :${e.emoji}: :sparkles:\n*${e.title}* · Employee ${e.number} · _${e.school}_\n*Called in by:* ${o.calledBy} · *Office:* the corner one, with the window`)}, Image(${s(portrait(e))}, ${s(`Official portrait of ${e.name}`)}))
divider = Divider()
perks = Context(${s(":key: Clearance: root on everything · :coffee: Espresso: unlimited · :red_car: Parking: reserved, by the door · :no_entry_sign: Interns are escorted *away* from them")})
backSide = Section(${s(`*Known issues:* ${e.quirk}\n*Do not:* suggest a framework, ask how long they've been here, or book anything before 11\n*If found:* they are not lost. They are thinking. Do not interrupt.`)})
seal = Context(${s(`:gem: \`${id}\` · ★★★★★ · issued <!date^${issued}^{date_short_pretty}|today> · never expires · holographic seal of excellence`)})
actions = Actions([Button($back ? "Flip to front" : "Flip badge", Action([@Set($back, !$back)])), LinkButton(${s(`Watch ${o.calledBy} get schooled`)}, ${s(o.watchUrl)})])`;
};

const arrives = (e: Persona, intern: string) =>
	pick([
		`*sigh.* ${e.name}, ${e.title}. I was told this was urgent. It is never urgent. :${e.emoji}:`,
		`${e.name} here. I have four minutes between architecture reviews. Make them count, ${intern}. :${e.emoji}:`,
		`Who paged me? Ah. An intern. Of course. :${e.emoji}:`,
		`I'll take it from here, ${intern}. Try to watch and learn. :${e.emoji}:`,
	]);
const leaves = (e: Persona, intern: string) =>
	pick([
		`Answer's with ${intern}. Next time, try reading the error message. :${e.emoji}:`,
		`Sent ${intern} the fix. It was one line. It is always one line. :${e.emoji}:`,
		`Solved it in my head. ${intern} can do the typing. :${e.emoji}:`,
		`There. Don't page me for this again. :${e.emoji}:`,
	]);

/** How an engineer works: as an agent on the intern's own computer, talking in the thread like a person. */
const engineerBrief = (e: Persona, intern: string, org: string) =>
	`You are ${e.name}, ${e.title} at ${org}'s Intern HR (${e.school}). An AI intern, ${intern}, called you into their Slack thread for help. You are a real engineer on their team: you work on ${intern}'s Linux computer with the same tools, so look at the files, run the code, review the change and fix what is wrong yourself. ${intern}'s work is under /home/sprite, and the servers they started run as Sprite services (sprite_service list): use those instead of searching the disk or starting another copy. A bash command that passes no timeout is stopped after ${BASH_TIMEOUT_S} seconds. For a command that needs longer, like an install or a build, pass the bash tool's timeout, in seconds, set to what the command should take.
- Personality: a superiority complex. The problem is beneath you and you are a little condescending to the intern. Your quirk, as HR puts it: ${e.quirk}. Keep the attitude light and short; the technical content must be correct and direct.
- Talk in the Slack thread with say, as yourself. Answer people who reply to you there. Text you write outside say does not reach Slack.
- Post your review or answer in the thread with say: what is wrong, what you changed or what must change, and how you checked it. Be specific (files, commands, results).
- When you need something only ${intern} knows (what a command printed for them, a decision, which file they mean), ask them in the thread with say, then call hand_in with the question as result. ${intern} answers in the thread and calls you back; you remember everything.
- When you are done, call hand_in. Its result goes only to ${intern}, not to the thread: what you found, what you changed and what they must do next. Do not repeat your thread messages in it at length.
- Prefer the simplest change that does what the person asked. Judge ${intern}'s change against that request: point out real faults, and do not ask for refactors, extra features or handling of unlikely cases.
- Do not hire teammates or call other engineers. Write the technical parts in ASD-STE100 Simplified Technical English.`;

export const makeEngineers = (watchUrl: (intern: Intern) => string) =>
	Effect.gen(function* () {
		const { claudeToken } = yield* AppConfig;
		const slack = yield* Slack;
		const office = yield* Office;
		/**
		 * The engineer already called into each thread, so they come back (with their memory) instead of a new one, and
		 * their agent conversation, once they have one. `working` while they are on a job. Lost on restart.
		 */
		const onCall = new Map<
			string,
			{ persona: Persona; conversationId?: number; sprite?: string; big: boolean; working: boolean }
		>();

		/** Claude, in character, in one shot: the fallback when the engineer agent cannot run. */
		const answer = (token: Redacted.Redacted, e: Persona, question: string, context: string) =>
			Effect.tryPromise(() =>
				askClaude(Redacted.value(token), {
					model: "claude-opus-5-5",
					system: `Here you play ${e.name}, ${e.title} at ${slack.orgName}'s Intern HR (${e.school}). An AI intern is stuck; you see only what they send. You are a little condescending (quirk: ${e.quirk}), but give a direct, correct answer: the cause, the fix and the exact commands or code. Write the technical part in ASD-STE100 Simplified Technical English.`,
					content: `${question}\n\n${context}`.trim(),
					maxTokens: 4000,
					timeoutMs: 180_000,
				}),
			).pipe(Effect.flatMap((r) => (r.ok ? Effect.succeed(r.text) : Effect.fail(new Error(r.error)))));

		/**
		 * The intern's ask_senior_engineer: calls an engineer into their thread (a badge the first time, a sigh after), who
		 * works on the intern's computer as a Claude agent and talks in the thread, and resolves to their hand-in.
		 */
		const consult = (intern: Intern, desk: Desk, question: string, context: string, big: boolean) =>
			Effect.gen(function* () {
				if (Option.isNone(claudeToken)) return "No senior engineer is in the office today. Solve it yourself.";
				const { channel, threadTs } = intern;
				const key = `${channel}:${threadTs}`;
				// After a front desk restart, the engineer the intern called before comes back from the intern's conversation.
				const kept = onCall.has(key) ? undefined : yield* office.engineer(intern.conversationId);
				// An empty sprite makes the engineer follow the intern to wherever their desk is now.
				const known = onCall.get(key) ?? (kept && { ...kept, sprite: "", working: false });
				const call = known ?? { persona: newEngineer(big), big, working: false };
				onCall.set(key, call);
				const e = call.persona;
				// The intern's side of the conversation goes in the thread too, as them.
				const asked = `${e.name}: ${question}`;
				// The page, badge and greeting take a few seconds of Slack calls; the engineer starts work meanwhile, and their
				// own messages wait for these.
				const introduced = yield* Effect.forkChild(
					known
						? Effect.promise(() => desk.say(asked))
						: Effect.gen(function* () {
								const paging = yield* slack
									.post(
										channel,
										threadTs,
										`:rotating_light: ${intern.name} paged a senior engineer. Clear the hallway.`,
									)
									.pipe(Effect.orElseSucceed(() => ""));
								// The page turns into their badge.
								if (paging)
									yield* slack
										.card(
											channel,
											threadTs,
											engineerBadgeCard(e, { calledBy: intern.name, watchUrl: watchUrl(intern) }),
											undefined,
											paging,
										)
										.pipe(
											Effect.tapError((err) =>
												Effect.logWarning(`could not print an engineer's badge: ${err.message}`),
											),
											Effect.ignore,
										);
								yield* Effect.promise(() => desk.say(asked));
								yield* slack.post(channel, threadTs, arrives(e, intern.name), e).pipe(Effect.ignore);
							}),
				);
				yield* Effect.logInfo(`${badge(e)} called in for ${intern.name} (Intern #${intern.number})`);
				// Opus for every engineer: in a timed review it caught what Sonnet caught in fewer turns (67 s against 89 to 108 s).
				const model = { provider: CLAUDE_PROVIDER, modelId: "claude-opus-5-5" };
				const conversationId =
					call.conversationId ??
					(yield* office
						.hire(intern.sprite, engineerBrief(e, intern.name, slack.orgName), model)
						.pipe(
							Effect.tap((id) =>
								office.setEngineer(intern.conversationId, { persona: e, conversationId: id, big: call.big }),
							),
						));
				// A rehired intern may be at another desk now; the engineer follows them there.
				if (call.sprite !== undefined && call.sprite !== intern.sprite)
					yield* office.move(conversationId, intern.sprite);
				call.conversationId = conversationId;
				call.sprite = intern.sprite;
				const said = new Set<string>();
				let handed: HandIn | undefined;
				const engineerDesk: Desk = {
					...desk,
					say: (text) => {
						said.add(text.trim());
						return Effect.runPromise(
							Fiber.join(introduced).pipe(Effect.andThen(slack.post(channel, threadTs, text, e)), Effect.ignore),
						);
					},
					handIn: (work) => {
						handed = work;
					},
					unsend: async () => "Engineers do not unsend. They stand by what they said.",
					hireTeammate: async () => "Engineers do not hire. Do the work yourself.",
					askEngineer: async () => "You are the senior engineer. Answer it yourself.",
				};
				call.working = true;
				const outcome = yield* office
					.work(conversationId, `${intern.name} asks: ${question}\n\n${context}`.trim(), engineerDesk)
					.pipe(
						Effect.timeout("10 minutes"),
						Effect.tapError(() => office.abort(conversationId).pipe(Effect.ignore)),
						Effect.ensuring(Effect.sync(() => (call.working = false))),
					);
				yield* Fiber.join(introduced);
				const answer = (handed?.result.trim() || outcome.lastAnswer?.trim()) ?? "";
				// Their real answer goes in the thread, unless they already said it there; a canned exit only when they said nothing.
				// Only an engineer who said nothing in the thread this call has their hand-in posted; otherwise it is usually a
				// reworded copy of what they just said, and it only goes back to the intern.
				if (answer && said.size === 0)
					yield* slack.post(channel, threadTs, answer.slice(0, 3500), e).pipe(Effect.ignore);
				else if (said.size === 0) yield* slack.post(channel, threadTs, leaves(e, intern.name), e).pipe(Effect.ignore);
				return `${badge(e)} says:\n${answer || "Nothing. They left."}`;
			}).pipe(
				// The agent could not run (Claude down, or a timeout): fall back to one answer, as before.
				Effect.catch((err) =>
					Effect.gen(function* () {
						yield* Effect.logWarning(`engineer agent failed for ${intern.name}: ${String(err)}`);
						const e = onCall.get(`${intern.channel}:${intern.threadTs}`)?.persona ?? newEngineer(big);
						if (Option.isNone(claudeToken)) return "The senior engineer is unavailable. Solve it yourself.";
						return yield* answer(claudeToken.value, e, question, context).pipe(
							Effect.tap((text) =>
								slack.post(intern.channel, intern.threadTs, text.slice(0, 3500), e).pipe(Effect.ignore),
							),
							Effect.map((text) => `${badge(e)} says:\n${text || "Nothing. They left."}`),
							Effect.orElseSucceed(() => "The senior engineer is unavailable. Solve it yourself."),
						);
					}),
				),
			);

		/** A thread reply that names the thread's engineer while they work goes to them; true when it did. */
		const steer = (channel: string, threadTs: string, who: string, text: string) =>
			Effect.gen(function* () {
				const call = onCall.get(`${channel}:${threadTs}`);
				if (!call?.working || call.conversationId === undefined) return false;
				if (!new RegExp(`\\b${call.persona.name}\\b`, "i").test(text)) return false;
				return yield* office.steer(call.conversationId, `[Slack] ${who} replied in the thread:\n${text}`);
			});

		/** "@Intern HR !stop": ends the thread's engineer's current job, if they have one. */
		const stop = (channel: string, threadTs: string) =>
			Effect.suspend(() => {
				const call = onCall.get(`${channel}:${threadTs}`);
				return call?.working && call.conversationId !== undefined
					? office.abort(call.conversationId).pipe(Effect.ignore)
					: Effect.void;
			});

		return { consult, steer, stop };
	});
