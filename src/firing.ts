import { Effect, Option, Queue } from "effect";
import { type Intern, Interns, personaOf } from "./db.ts";
import { Memory } from "./memory.ts";
import { type HandIn, Office, type RunOutcome } from "./office.ts";
import { badge, fallbackLastWords, firing, type Mood } from "./persona.ts";
import { Slack } from "./slack.ts";
import { isTeammate } from "./team.ts";
import { count } from "./telemetry.ts";

/**
 * Why `user` (named `who`) may not fire interns early, or undefined when they may: only whoever hired them or the
 * maintainer may. Guests off the hire whitelist may only once the interns have handed in, as a lead lingering for its team.
 */
export const fireRefusal = (
	user: string,
	who: string,
	requester: string,
	names: string,
	maintainer: string,
	whitelisted: (user: string) => boolean,
	handedIn = false,
) =>
	user === maintainer
		? undefined
		: !whitelisted(user) && !handedIn
			? `Only people on the hire list can fire an intern early. ${names} will leave once the work is handed in.`
			: who !== requester
				? `Only ${requester}, who hired ${names}, can fire them.`
				: undefined;

/** The end of a shift: the result, the pink slip and last words in the thread, and the desk put to sleep. */
export const makeFiring = (hr: {
	/** Working interns someone let go early, with why for the pink slip. */
	readonly laidOff: Map<number, string>;
	readonly roster: (mate: Intern, line: string) => Effect.Effect<void>;
	/** Gets the fired intern's exit report to the maintainers; `ending` says how the shift ended. */
	readonly exitInterview: (intern: Intern, ending: string) => Effect.Effect<void>;
	/** Interns who handed in and wait for replies, by number. */
	readonly lingering: ReadonlyMap<number, Queue.Queue<string>>;
}) =>
	Effect.gen(function* () {
		const interns = yield* Interns;
		const memory = yield* Memory;
		const office = yield* Office;
		const slack = yield* Slack;
		const { laidOff, roster, exitInterview, lingering } = hr;

		/** Posts the result, the firing, the last words, and freezes the Sprite. */
		const fire = Effect.fn("Hr.fire")(function* (
			intern: Intern,
			stintStart: number,
			outcome: RunOutcome,
			work: HandIn | undefined,
			resultPosted = false,
			/** Everything the intern already said in the thread this shift. */
			relayedText: ReadonlySet<string> = new Set(),
		) {
			yield* Effect.sync(() => count("fired", { mood: work?.mood ?? "none" }));
			const p = personaOf(intern);
			// Nobody polls GitHub for an intern who no longer works here.
			yield* office.stopWatches(intern.conversationId).pipe(Effect.ignore);
			const letGoBecause = laidOff.get(intern.number);
			const layoff = laidOff.delete(intern.number);
			const mood: Mood = work?.mood ?? (outcome.ok || layoff ? "fine" : "failed");
			// A hand-in that leaves "result" empty because the intern already answered says nothing new; an empty
			// string is not a result, so it must not shadow the fallbacks below.
			const handed = work?.result.trim() ? work.result : undefined;
			const result =
				handed ??
				(layoff ? "i got let go before i could finish. sorry." : undefined) ??
				outcome.lastAnswer ??
				(outcome.reason ? `i couldn't finish (${outcome.reason}). sorry.` : "i handed in nothing. sorry.");
			const lastWords = work?.lastWords ?? fallbackLastWords(mood);
			// An empty result, or one the intern already said word for word (a `say`, or its last answer on a shift with
			// no hand-in), is already answered in the thread.
			if (isTeammate(intern)) {
				// The coordinator gets the result and posts the team's deliverable; the thread gets one roster line.
				const coordinator = Option.getOrUndefined(yield* interns.byNumber(intern.team as number));
				const note = `[Team] ${p.name} handed in: ${result.slice(0, 2000)}`;
				const mailbox = coordinator && lingering.get(coordinator.number);
				// A lead who already handed in is waiting for the team: this puts them back to work to combine it.
				if (mailbox && result.trim())
					yield* Queue.offer(
						mailbox,
						`${note}\nYou're still here: fold it into the team's result, then call hand_in again.`,
					);
				else if (coordinator?.status === "working" && result.trim())
					yield* office.steer(coordinator.conversationId, note);
				yield* roster(intern, `:no_entry: ${badge(p)} is done. _${lastWords}_`);
			} else if (!resultPosted && result.trim() && !relayedText.has(result)) {
				yield* slack.post(intern.channel, intern.threadTs, result, p).pipe(Effect.ignore);
				yield* memory.remember(intern.channel, intern.threadTs, { intern: intern.number, name: intern.name }, result);
			}
			if (!isTeammate(intern)) {
				const pinkSlip = layoff ? `:no_entry: *${badge(p)} has been let go ${letGoBecause}.*` : firing(p, mood);
				yield* slack.post(intern.channel, intern.threadTs, pinkSlip).pipe(Effect.ignore);
				yield* slack.post(intern.channel, intern.threadTs, `_${lastWords}_`, p).pipe(Effect.ignore);
			}
			// Teammates may still be working at the same desk; only the last one out lets it sleep.
			const stillThere = (yield* interns.working).some((i) => i.sprite === intern.sprite && i.number !== intern.number);
			if (!stillThere) yield* office.fire(intern.sprite);
			const now = Date.now();
			yield* interns.update(intern.number, {
				status: "fired",
				firedAt: now,
				tenureMs: intern.tenureMs + (now - stintStart),
				mood,
				lastWords,
				jobTitle: work?.jobTitle ?? intern.jobTitle ?? "Did something, probably",
			});
			const ending = layoff
				? `HR let you go ${letGoBecause}.`
				: work
					? `You handed in (mood: ${mood}).`
					: `You never handed in; the run ended ${outcome.ok ? "without a hand-in" : `with: ${outcome.reason}`}.`;
			yield* exitInterview(intern, `${ending} Your result in the thread: ${result.slice(0, 1500)}`).pipe(
				Effect.forkDetach(),
			);
			yield* Effect.logInfo(`fired ${badge(p)} after ${((now - stintStart) / 1000).toFixed(1)}s (${mood})`);
		});

		return fire;
	});
