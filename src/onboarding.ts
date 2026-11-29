import { randomUUID } from "node:crypto";
import { Cause, Effect, Fiber, Option, Ref } from "effect";
import { Invented, PERSONA_PROMPT, transcript } from "./briefs.ts";
import { AppConfig } from "./config.ts";
import { type Intern, Interns } from "./db.ts";
import { funnyEmoji } from "./emoji.ts";
import { Llm } from "./llm.ts";
import { Mailroom } from "./mailroom.ts";
import { Office } from "./office.ts";
import {
	badge,
	badgeCard,
	freshName,
	hello,
	inventedPersona,
	newPersona,
	onboarding,
	type Persona,
} from "./persona.ts";
import { watchLink } from "./progress.ts";
import { type ContextLine, Slack } from "./slack.ts";
import { isTeammate } from "./team.ts";

/** HR's hiring paperwork: a new intern's number, name and persona, their record, and their badge in the thread. */
export const makeOnboarding = (watchUrl: (intern: Intern) => string) =>
	Effect.gen(function* () {
		const { semojiUrl } = yield* AppConfig;
		const interns = yield* Interns;
		const llm = yield* Llm;
		const mailroom = yield* Mailroom;
		const office = yield* Office;
		const slack = yield* Slack;

		// Numbers are handed out when hiring starts, so two hires in flight never share one.
		const lastNumber = yield* Ref.make((yield* interns.nextNumber) - 1);
		// Every name HR gave out. A new intern never takes a name from this registry.
		const nameRegistry = yield* Ref.make(new Set((yield* interns.all).map((i) => i.name.toLowerCase())));
		/** Takes a new name and records it in one step, so two hires at the same time cannot get the same name. */
		const claimName = (suggested?: string): Effect.Effect<string> =>
			Ref.modify(nameRegistry, (taken) => {
				const name = freshName(taken, suggested);
				return [name, new Set(taken).add(name.toLowerCase())] as const;
			});
		/**
		 * Tells the thread a hire or rehire fell through, without Fly's or anyone's raw error text. A restart (an
		 * interrupt) is not a failure: the next front desk rejoins an intern on the clock and replays a cut-off hire.
		 */
		const onboardingFailed = (channel: string, threadTs: string) =>
			Effect.tapCause((cause: Cause.Cause<unknown>) =>
				Effect.gen(function* () {
					if (Cause.hasInterruptsOnly(cause)) return;
					yield* Effect.logError("onboarding failed", cause);
					yield* slack
						.post(channel, threadTs, "HR lost the paperwork and couldn't onboard an intern. Try again in a minute.")
						.pipe(Effect.ignore);
				}),
			);
		/** The next intern number, so a hire can claim a desk before the persona is cast. */
		const nextNumber = Ref.updateAndGet(lastNumber, (n) => n + 1);
		/** A new persona for a task: a name nobody had before, a quirk, and a funny custom emoji. */
		const cast = Effect.fn("Hr.cast")(function* (task: string, lines: ReadonlyArray<ContextLine>, reserved?: number) {
			const number = reserved ?? (yield* nextNumber);
			// semoji searches the Slack workspace's own emoji, so a new intern can sign a message with a funny custom emoji.
			// It runs alongside the persona call, so a slow answer does not hold up the hire.
			const funny = yield* Effect.forkChild(Effect.promise(() => funnyEmoji(Option.getOrUndefined(semojiUrl))));
			// The name registry: every name HR gave out, so no intern (teammates included) gets the name of an earlier one.
			const registry = [...(yield* Ref.get(nameRegistry))];
			const note =
				registry.length === 0
					? "No intern has a name yet. Pick any name."
					: `Earlier interns have these names. Do not use one of them:\n${registry.slice(-80).join(", ")}`;
			const invented = yield* llm
				.json(
					Invented,
					PERSONA_PROMPT,
					`The task: ${task}\n\n${note}\n\nThe conversation, oldest first:\n${transcript(lines.slice(-15))}`,
				)
				.pipe(Effect.option);
			const name = yield* claimName(Option.map(invented, (i) => i.name).pipe(Option.getOrUndefined));
			const persona: Persona = {
				...(Option.isSome(invented) ? inventedPersona(number, invented.value, name) : newPersona(number, name)),
				emoji: yield* Fiber.join(funny),
			};
			return persona;
		});

		/** Gives a persona a conversation at `sprite`, records them, prints their badge (into `printAt` when given) and says hello. */
		const onboard = Effect.fn("Hr.onboard")(function* (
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
		) {
			const conversationId = yield* office.hire(at.sprite, yield* mailroom.instructions(persona));
			const intern: Intern = {
				...persona,
				sprite: at.sprite,
				conversationId,
				status: "working",
				channel: at.channel,
				threadTs: at.threadTs,
				requester: at.requester,
				jobTitle: null,
				mood: null,
				lastWords: null,
				hiredAt: Date.now(),
				firedAt: null,
				tenureMs: 0,
				rehires: 0,
				networkPolicy: null,
				viewKey: randomUUID().replaceAll("-", ""),
				team: at.team,
			};
			yield* interns.insert(intern);
			if (isTeammate(intern)) {
				yield* Effect.logInfo(`hired ${badge(persona)} in ${at.sprite} (team #${at.team})`);
				return intern;
			}
			const { printAt } = at;
			yield* slack
				.card(
					at.channel,
					at.threadTs,
					badgeCard(persona, {
						supervisor: at.supervisor,
						desk: at.sprite,
						watchUrl: watchUrl(intern),
						rehires: 0,
					}),
					undefined,
					printAt,
				)
				.pipe(
					Effect.tapError((e) => Effect.logWarning(`could not print a badge: ${e.message}`)),
					Effect.catch(() =>
						printAt
							? slack.update(at.channel, printAt, onboarding(), [
									{ type: "section", text: { type: "mrkdwn", text: onboarding() } },
									watchLink(watchUrl(intern), persona.name),
								])
							: Effect.void,
					),
					Effect.ignore,
				);
			yield* Effect.logInfo(`hired ${badge(persona)} in ${at.sprite}${at.team ? ` (team #${at.team})` : ""}`);
			yield* slack.post(at.channel, at.threadTs, hello(persona), persona).pipe(Effect.ignore);
			return intern;
		});

		return { nextNumber, cast, onboard, onboardingFailed };
	});
