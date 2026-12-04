import { Effect, Fiber, Option, Semaphore } from "effect";
import { assignment, coordinatorBrief, STINT_START, teammateBrief } from "./briefs.ts";
import { AppConfig } from "./config.ts";
import { type Desk, type Intern, Interns, personaOf } from "./db.ts";
import { Mailroom } from "./mailroom.ts";
import { Memory } from "./memory.ts";
import { Office } from "./office.ts";
import { badge, badgeCard, onboarding, type Persona, welcomeBack } from "./persona.ts";
import { watchLink } from "./progress.ts";
import { type ContextLine, type MessageEvent, Slack } from "./slack.ts";
import { count } from "./telemetry.ts";

/** Hiring: a new intern or team for a request, a rehire, and a coordinator's hire_teammate. */
export const makeHiring = (hr: {
	readonly watchUrl: (intern: Intern) => string;
	readonly nextNumber: Effect.Effect<number>;
	readonly cast: (task: string, lines: ReadonlyArray<ContextLine>, number?: number) => Effect.Effect<Persona>;
	readonly onboard: (
		persona: Persona,
		at: {
			sprite: string;
			channel: string;
			threadTs: string;
			requester: string;
			team: number | null;
			supervisor: string;
			printAt?: string;
		},
	) => Effect.Effect<Intern, unknown>;
	readonly claimDesk: (number: number, onWait: Effect.Effect<void>) => Effect.Effect<Desk, unknown>;
	readonly roster: (mate: Intern, line: string) => Effect.Effect<void>;
	/** Lets later messages in a thread through once its first request has an intern. */
	readonly onboarded: (key: string) => Effect.Effect<void>;
	/** One stint of work; see Hr's shift. */
	readonly shift: (intern: Intern, input: string) => Effect.Effect<void, unknown>;
}) =>
	Effect.gen(function* () {
		const interns = yield* Interns;
		const mailroom = yield* Mailroom;
		const memory = yield* Memory;
		const office = yield* Office;
		const slack = yield* Slack;
		const { access } = yield* AppConfig;
		/** Whether one of `ids` is who a team's lead works for; interns keep the requester's Slack name, not their ID. */
		const startedByOneOf = (lead: Intern, ids: ReadonlyArray<string>) =>
			Effect.map(
				Effect.forEach(ids, (id) => slack.userName(id)),
				(names) => names.includes(lead.requester),
			);
		const { watchUrl, nextNumber, cast, onboard, claimDesk, roster, onboarded, shift } = hr;

		/** What HR remembers that could help with a task, as a section for the intern's assignment. */
		const recollection = (requester: string, handle: string, task: string) =>
			Effect.all(
				[
					// Honcho's peer card and representation of the requester, which a question to recall leaves out.
					memory.context(handle),
					memory.recall(
						`An intern is about to work for ${requester} on this task: ${task}\nWhat from earlier internships would help: ${requester}'s preferences and earlier requests to interns, and how past interns handled similar work? A few short bullet points. If nothing relevant is known, say exactly "nothing".`,
					),
				],
				{ concurrency: "unbounded" },
			).pipe(
				Effect.map(([known, brief]) =>
					[
						known ? `What HR knows about ${requester} (may be out of date):\n${known}` : "",
						brief && !/^nothing\.?$/i.test(brief)
							? `What HR remembers from earlier internships (may be out of date; recall asks for more):\n${brief}`
							: "",
					]
						.filter(Boolean)
						.map((section) => `\n\n${section}`)
						.join(""),
				),
			);

		/** Each coordinator's assignment, for the teammates they hire, and their teammates' shifts. Lost on restart. */
		const teams = new Map<number, { brief: string; shifts: Array<Fiber.Fiber<unknown, unknown>> }>();

		/**
		 * Hires one intern for a task. Every hired intern leads their own team: they can hire teammates onto the same desk
		 * and seat with hire_teammate, and a request for several (`size` > 1) tells them to. The hire ends when the whole
		 * team is done.
		 */
		const hire = Effect.fn("Hr.hire")(function* (
			event: MessageEvent,
			threadTs: string,
			requester: string,
			task: string,
			size = 1,
		) {
			yield* Effect.sync(() => count("hires", { teammates: size - 1 }));
			const welcome = onboarding();
			const welcomeTs = yield* slack.post(event.channel, threadTs, welcome).pipe(Effect.orElseSucceed(() => ""));
			// The welcome says, in small print, what HR is doing right now, until the badge prints over it.
			const doing = (step: string) =>
				welcomeTs
					? slack.update(event.channel, welcomeTs, `${welcome} ${step}`, [
							{ type: "section", text: { type: "mrkdwn", text: welcome } },
							{ type: "context", elements: [{ type: "mrkdwn", text: `:hourglass_flowing_sand: ${step}` }] },
						])
					: Effect.void;
			yield* doing("Reading the thread…");
			const lines = yield* slack.context(event.channel, event.thread_ts);
			// The desk is claimed and wiped while the persona is cast, since the wipe is the slow part of a hire.
			const number = yield* nextNumber;
			const handle = yield* slack.userHandle(event.user ?? "");
			const started = Date.now();
			const [persona, [desk, remembered]] = yield* Effect.all(
				[
					doing("Picking a name and a personality, and finding a free desk…").pipe(
						Effect.andThen(cast(task, lines, number)),
					),
					// claimDesk wipes the desk back to a fresh computer, the slow part, while HR checks what it remembers.
					Effect.all(
						[
							claimDesk(
								number,
								doing("No desk is free yet (all taken, or still being set up). The new intern is waiting for one…"),
							),
							recollection(requester, handle, task),
						],
						{ concurrency: "unbounded" },
					),
				],
				{ concurrency: "unbounded" },
			);
			yield* Effect.logInfo(
				`${desk.name} and a persona for #${number} ready in ${((Date.now() - started) / 1000).toFixed(1)}s`,
			);
			yield* doing(`Opening ${persona.name}'s mailbox and starting their computer…`);
			const intern = yield* onboard(persona, {
				sprite: desk.name,
				channel: event.channel,
				threadTs,
				requester,
				team: persona.number,
				supervisor: requester,
				// The "badge printing" message turns into the printed badge.
				...(welcomeTs ? { printAt: welcomeTs } : {}),
			});
			yield* onboarded(`${event.channel}:${threadTs}`);
			yield* memory.remember(
				event.channel,
				threadTs,
				{ slackUser: event.user ?? "", handle: yield* slack.userHandle(event.user ?? ""), name: requester },
				event.text ?? "",
			);
			const brief = `${assignment(requester, event.text ?? "", task, lines)}${remembered}`;
			yield* lead(intern, brief, size > 1 ? `${brief}${coordinatorBrief(size)}` : brief);
		});

		/** A team lead's shift: `brief` is what their teammates get, `input` what they get; the seat waits for the team. */
		const lead = (intern: Intern, brief: string, input: string) => {
			const team = { brief, shifts: [] as Array<Fiber.Fiber<unknown, unknown>> };
			teams.set(intern.number, team);
			return shift(intern, input).pipe(
				// Teammates outlast a coordinator who hands in early; the seat stays taken until the last one is done.
				Effect.andThen(Effect.suspend(() => Fiber.joinAll(team.shifts))),
				Effect.ignore,
				Effect.ensuring(Effect.sync(() => teams.delete(intern.number))),
			);
		};

		/** A coordinator's hire_teammate: a new intern at the coordinator's desk, working on `job`. */
		/** Hands out a coordinator's former teammates one at a time, so parallel hires never bring back the same one. */
		const formerLock = yield* Semaphore.make(1);
		/** Claims a former teammate of the coordinator who is off the clock; none when every one is back. */
		const claimFormer = (coordinator: Intern) =>
			formerLock.withPermits(1)(
				Effect.gen(function* () {
					const former = (yield* interns.onTeam(coordinator.number)).find(
						(i) => i.number !== coordinator.number && i.status === "fired",
					);
					if (former) yield* interns.update(former.number, { status: "working" });
					return former;
				}),
			);

		/**
		 * One teammate for a coordinator: their former teammate back if one is off the clock (a rehired coordinator gets
		 * their old team back), otherwise a new intern.
		 */
		const hireOne = (coordinator: Intern, job: string) =>
			Effect.gen(function* () {
				const team = teams.get(coordinator.number);
				const lines = yield* slack.context(coordinator.channel, coordinator.threadTs);
				const former = yield* claimFormer(coordinator);
				let mate: Intern;
				if (former) {
					if (former.sprite !== coordinator.sprite) yield* office.move(former.conversationId, coordinator.sprite);
					yield* office
						.brief(former.conversationId, yield* mailroom.instructions(personaOf(former)))
						.pipe(Effect.ignore);
					mate = {
						...former,
						sprite: coordinator.sprite,
						status: "working",
						channel: coordinator.channel,
						threadTs: coordinator.threadTs,
						requester: coordinator.requester,
						rehires: former.rehires + 1,
					};
					yield* interns.update(mate.number, {
						sprite: mate.sprite,
						channel: mate.channel,
						threadTs: mate.threadTs,
						requester: mate.requester,
						rehires: mate.rehires,
					});
					yield* Effect.logInfo(`rehired ${badge(personaOf(mate))} onto team #${coordinator.number}`);
				} else
					mate = yield* onboard(yield* cast(job, lines), {
						sprite: coordinator.sprite,
						channel: coordinator.channel,
						threadTs: coordinator.threadTs,
						requester: coordinator.requester,
						team: coordinator.number,
						supervisor: `${coordinator.name} (coordinator)`,
					});
				const persona = personaOf(mate);
				yield* roster(
					mate,
					`:${mate.emoji}: ${badge(persona)}${former ? " (back again)" : ""} <${watchUrl(mate)}|is working>: ${job.split("\n")[0]?.slice(0, 100)}`,
				);
				const everyone = (yield* interns.onTeam(coordinator.number))
					.filter((i) => i.status === "working" || i.number === mate.number)
					.map(personaOf);
				const input = `${former ? "You've been rehired! " : ""}${coordinator.name} (Intern #${coordinator.number}), the coordinator of this task, ${former ? "brought you back" : "hired you"} to help with it.

Your part: ${job}

${team?.brief ?? `The task is in the Slack thread; ask ${coordinator.name} with team_message if anything is unclear.`}${teammateBrief(everyone, personaOf(coordinator), persona)}`;
				const fiber = yield* shift(mate, input).pipe(
					Effect.catchCause((cause) => Effect.logError(`${badge(persona)}'s shift failed`, cause)),
					Effect.forkDetach(),
				);
				team?.shifts.push(fiber);
				return `${persona.name} (Intern #${persona.number})${former ? ", back from your old team" : ""}`;
			}).pipe(
				Effect.catchCause((cause) => Effect.logError("hiring a teammate failed", cause).pipe(Effect.as(undefined))),
			);

		/** `count` new interns at the desk, each working on `job`, on the team the intern leads or is on. */
		const addTeammates = (intern: Intern, job: string, count: number) =>
			Effect.gen(function* () {
				const coordinator =
					intern.team === null || intern.team === intern.number
						? intern
						: Option.getOrUndefined(yield* interns.byNumber(intern.team));
				if (!coordinator) return "HR could not find your team's coordinator. Do that part yourself.";
				// An intern hired before every hire led a team becomes their own team's lead on their first hire.
				if (coordinator.team === null) yield* interns.update(coordinator.number, { team: coordinator.number });
				// A backstop against a lead hiring in a loop ("hire and fire interns until you can't" hired 541): a team that
				// a banned person started hires no one, and past TEAM_LIMIT interns ever on one team (GUEST_TEAM_LIMIT for a
				// guest's), every hire is refused.
				if (yield* startedByOneOf(coordinator, access.bannedUsers()))
					return "HR does not hire for this team any more. Do the rest yourself or hand in.";
				const whitelist = access.whitelist();
				const guest = whitelist.length > 0 && !(yield* startedByOneOf(coordinator, whitelist));
				const ceiling = access.teamLimit(guest);
				const left = ceiling - (yield* interns.onTeam(coordinator.number)).length;
				if (left <= 0)
					return `Your team already had ${ceiling} interns, which is HR's limit for one team. Do the rest yourself or hand in.`;
				const n = Math.max(1, Math.min(Math.round(count), 10, left));
				const hired = (yield* Effect.all(
					Array.from({ length: n }, () => hireOne(coordinator, job)),
					{ concurrency: 10 },
				)).filter((name) => name !== undefined);
				if (hired.length === 0) return "HR could not hire a teammate just now. Do that part yourself.";
				const failed = n - hired.length;
				return `You hired ${hired.join(", ")}. They start now on: ${job}. They share your computer. Put their tasks on team_tasks and talk with team_message.${failed ? ` HR could not hire ${failed} more just now.` : ""}`;
			});

		/** The hire_teammate tool. */
		const hireTeammate = (intern: Intern) => (job: string, count: number) =>
			Effect.runPromise(addTeammates(intern, job, count));

		/** Someone in a working intern's thread asked for more interns: `count` join the lead's team; false if none could. */
		const teammateFor = (lead: Intern, who: string, text: string, count: number) =>
			Effect.gen(function* () {
				const hired = yield* addTeammates(
					lead,
					`${who} asked in the thread for ${count === 1 ? "another intern" : `${count} more interns`}: "${text}"`,
					count,
				);
				if (!hired.startsWith("You hired")) return false;
				yield* office.steer(
					lead.conversationId,
					`[HR] ${who} asked for ${count === 1 ? "another intern" : `${count} more interns`}, so HR hired them onto your team for it. ${hired}`,
				);
				return true;
			});

		const rehire = Effect.fn("Hr.rehire")(function* (
			former: Intern,
			event: MessageEvent,
			threadTs: string,
			requester: string,
			request: string,
		) {
			const p = personaOf(former);
			const welcome = `Re-onboarding ${badge(p)}. Please hold.`;
			const welcomeTs = yield* slack
				.postBlocks(event.channel, threadTs, welcome, [
					{ type: "section", text: { type: "mrkdwn", text: welcome } },
					watchLink(watchUrl(former), p.name),
				])
				.pipe(Effect.orElseSucceed(() => ""));
			// Claim them first, so nobody hands their desk to someone else meanwhile.
			yield* interns.update(former.number, { status: "working" });
			// A fired intern whose desk nobody has taken since (or who still has a pre-desk Sprite) picks up where they left off.
			const desk = (yield* interns.desks).find((d) => d.name === former.sprite);
			const retired = former.status !== "fired" || (desk !== undefined && desk.occupant !== former.number);
			let sprite = former.sprite;
			if (retired) {
				const fresh = yield* claimDesk(
					former.number,
					slack.post(event.channel, threadTs, "Every desk is taken. Waiting for one to free up.").pipe(Effect.ignore),
				);
				yield* office.move(former.conversationId, fresh.name);
				sprite = fresh.name;
			}
			// Hired under older instructions, they would not know about tools added since.
			yield* office.brief(former.conversationId, yield* mailroom.instructions(p)).pipe(Effect.ignore);
			// A rehired intern leads their own team, even one who was on someone else's before.
			const intern: Intern = {
				...former,
				team: former.number,
				sprite,
				status: "working",
				channel: event.channel,
				threadTs,
				requester,
			};
			yield* interns.update(former.number, {
				sprite,
				status: "working",
				channel: event.channel,
				threadTs,
				requester,
				team: former.number,
				rehires: former.rehires + 1,
			});
			// Their old badge stopped working when they were fired; HR reissues it once they have a desk.
			if (welcomeTs)
				yield* slack
					.card(
						event.channel,
						threadTs,
						badgeCard(p, {
							supervisor: requester,
							desk: sprite,
							watchUrl: watchUrl(former),
							rehires: former.rehires + 1,
						}),
						undefined,
						welcomeTs,
					)
					.pipe(
						Effect.tapError((e) => Effect.logWarning(`could not reissue a badge: ${e.message}`)),
						Effect.ignore,
					);
			yield* slack.post(event.channel, threadTs, welcomeBack(p), p).pipe(Effect.ignore);
			const lines = yield* slack.context(event.channel, event.thread_ts);
			const input = `You've been rehired! ${retired ? "Your old computer was wiped while you were gone, so this one is fresh; you still remember last time." : "Your files from last time are still on your computer."}\n\n${assignment(requester, request, request || "Whatever they ask in the conversation below.", lines)}`;
			yield* memory.remember(
				event.channel,
				threadTs,
				{ slackUser: event.user ?? "", handle: yield* slack.userHandle(event.user ?? ""), name: requester },
				event.text ?? "",
			);
			const remembered = yield* recollection(
				requester,
				yield* slack.userHandle(event.user ?? ""),
				request || "whatever they ask in the thread",
			);
			yield* interns.dropPendingHire(`${event.channel}:${threadTs}`);
			yield* lead({ ...intern, rehires: former.rehires + 1 }, input, `${input}${remembered}`);
		});

		/** Who "rehire <who>" (a name or a number) means, or why it is nobody HR can rehire: a line for the thread and the log. */
		const findFormer = (who: string) =>
			Effect.gen(function* () {
				const found = /^\d+$/.test(who)
					? Option.toArray(yield* interns.byNumber(Number(who)))
					: yield* interns.byName(who);
				if (found.length === 0)
					return { say: `HR has no record of an intern called "${who}".`, why: `rehire: no intern called ${who}` };
				if (found.length > 1) {
					const options = found.map((i) => `\`rehire #${i.number}\` (${i.jobTitle ?? "no record"})`).join(", ");
					return {
						say: `Several former interns go by ${who}. Specify: ${options}`,
						why: `rehire: several called ${who}`,
					};
				}
				const former = found[0] as Intern;
				if (former.status === "working")
					return { say: `${badge(personaOf(former))} is already on the clock.`, why: "rehire: already working" };
				return { former };
			});

		/**
		 * Whether the thread's working intern already has `text` in the assignment that started their stint. Their
		 * assignment quotes the thread as it was at the hire, so a message that waited for the hire is often in it.
		 */
		const inAssignment = (channel: string, threadTs: string, text: string) =>
			Effect.gen(function* () {
				const hired = Option.getOrUndefined(yield* interns.byThread(channel, threadTs));
				const snippet = text.trim().slice(0, 200);
				if (hired?.status !== "working" || !snippet) return false;
				const steps = yield* office.timeline(hired.conversationId).pipe(Effect.orElseSucceed(() => []));
				const start = steps.findLast((s) => s.kind === "input" && STINT_START.test(s.text));
				return start?.kind === "input" && start.text.includes(snippet);
			});

		/**
		 * Interns a restart left "working" on their last, finished stint because it cut off their rehire before the
		 * request reached them. They go back off the clock, so the saved rehire request replays instead.
		 */
		const cutOffRehires = Effect.gen(function* () {
			const cutOff = new Set<number>();
			for (const intern of yield* interns.working) {
				const steps = yield* office.timeline(intern.conversationId).pipe(Effect.orElseSucceed(() => []));
				const firedAt = intern.firedAt;
				if (firedAt === null || steps.some((s) => s.kind === "input" && s.at > firedAt)) continue;
				yield* Effect.logInfo(`${badge(personaOf(intern))}'s rehire was cut off by a restart`);
				yield* interns.update(intern.number, { status: "retired" });
				cutOff.add(intern.number);
			}
			return cutOff;
		});

		return { hire, rehire, hireTeammate, teammateFor, findFormer, inAssignment, cutOffRehires };
	});
