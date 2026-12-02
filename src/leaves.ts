import { Effect, Option } from "effect";
import { type Desk, type Intern, Interns, type Leave, personaOf } from "./db.ts";
import { decodeTrigger } from "./leave.ts";
import { Office } from "./office.ts";
import { badge } from "./persona.ts";
import { Slack } from "./slack.ts";

/** Interns on leave: waking them at their trigger or on a reply, at whatever desk is free then. */
export const makeLeaves = (hr: {
	readonly claimDesk: (number: number, onWait: Effect.Effect<void>) => Effect.Effect<Desk, unknown>;
	/** Holds one of the office's seats while `work` runs. */
	readonly withSeat: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
	/** One stint of work; see Hr's shift. */
	readonly shift: (intern: Intern, input: string) => Effect.Effect<void, unknown>;
}) =>
	Effect.gen(function* () {
		const interns = yield* Interns;
		const office = yield* Office;
		const slack = yield* Slack;
		const { claimDesk, withSeat, shift } = hr;

		/** Puts an intern on leave back to work at a free desk, with the task they left for themselves. Returns at once. */
		const wake = (intern: Intern, leave: Leave, from?: string) =>
			Effect.gen(function* () {
				// The timer and a reply can both try; only the one that ends the leave wakes the intern.
				if (!(yield* interns.endLeave(leave.id, "woken"))) return;
				const p = personaOf(intern);
				const trigger = decodeTrigger(leave.trigger);
				// The seat comes first, like a hire: holding a desk while waiting for a seat could deadlock with hires.
				yield* withSeat(
					Effect.gen(function* () {
						// The desk the intern left is gone, or someone else's and wiped. What the intern needs is in the leave row.
						const desk = yield* claimDesk(
							intern.number,
							slack
								.post(
									intern.channel,
									intern.threadTs,
									`Every desk is taken, so ${p.name} waits for one to free up before the wake.`,
								)
								.pipe(Effect.ignore),
						);
						yield* office.resetDesk(desk.name, desk.golden);
						yield* office.move(intern.conversationId, desk.name);
						yield* interns.update(intern.number, { status: "working", sprite: desk.name });
						yield* slack
							.post(
								intern.channel,
								intern.threadTs,
								`:hourglass_flowing_sand: ${p.name} is back from leave (${trigger.text}) at ${desk.name}. Picking up: ${leave.task.slice(0, 400)}`,
							)
							.pipe(Effect.ignore);
						const input = [
							from
								? `HR: someone replied before your leave ended (${trigger.text}), so HR woke you early.\n${from}`
								: `HR: your leave is over. The event you waited for happened: ${trigger.text}.`,
							`This is the task you left for yourself:\n${leave.task}`,
							`Your desk went back to the pool while you were away and may have been wiped, so anything you left in the files is gone. You have a clean computer now. Do the task now, then call hand_in.`,
						]
							.filter(Boolean)
							.join("\n");
						yield* shift({ ...intern, sprite: desk.name, status: "working" }, input);
					}),
				);
			}).pipe(
				Effect.catchCause((cause) =>
					Effect.logError(`waking ${badge(personaOf(intern))} failed`, cause).pipe(
						Effect.andThen(
							slack.post(
								intern.channel,
								intern.threadTs,
								`HR could not bring ${intern.name} back from leave. Rehire them in this thread to pick up the task.`,
							),
						),
						Effect.ignore,
					),
				),
				Effect.forkDetach,
				Effect.asVoid,
			);

		/** Wakes every intern whose leave is due. Runs on a timer, so a leave survives a deploy. */
		const wakeDue = Effect.gen(function* () {
			for (const leave of yield* interns.leaves) {
				if (leave.firesAt > Date.now()) continue;
				const intern = Option.getOrUndefined(yield* interns.byNumber(leave.intern));
				// An intern who was let go or rehired while on leave has nothing to wake.
				if (intern?.status !== "on_leave") {
					yield* interns.endLeave(leave.id, "cancelled");
					continue;
				}
				yield* Effect.logInfo(`waking ${badge(personaOf(intern))} from leave ${leave.id}`);
				yield* wake(intern, leave);
			}
		});

		return { wake, wakeDue };
	});
