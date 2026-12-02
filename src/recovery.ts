import { Effect, Schedule } from "effect";
import { type Intern, type Interns, personaOf } from "./db.ts";
import { badge } from "./persona.ts";
import type { MessageEvent } from "./slack.ts";
import { isTeammate } from "./team.ts";

/** HR's start after a restart: set up desks, replay cut-off hires, wake interns on leave, and rejoin working interns. */
export const makeRecover = (hr: {
	readonly interns: Interns["Service"];
	/** furnish sets up missing desks; maintain rebuilds one overdue free desk, if any. */
	readonly desks: { readonly furnish: Effect.Effect<void, unknown>; readonly maintain: Effect.Effect<void> };
	/** Interns whose rehire a restart cut off, by number; they don't rejoin. */
	readonly cutOffRehires: Effect.Effect<ReadonlySet<number>>;
	readonly route: (event: MessageEvent) => Effect.Effect<void, unknown>;
	readonly wakeDue: Effect.Effect<void, unknown>;
	/** One stint of work; see Hr's shift. */
	readonly shift: (intern: Intern, input: string | undefined) => Effect.Effect<void, unknown>;
	/** Holds one of the office's seats while `work` runs. */
	readonly withSeat: <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
}) =>
	// Pi Durable resumes every interrupted run on its own; HR only has to sit back down next to each one.
	Effect.gen(function* () {
		const { interns, desks, cutOffRehires, route, wakeDue, shift, withSeat } = hr;
		yield* desks.furnish.pipe(
			Effect.catchCause((cause) => Effect.logError("setting up desks failed", cause)),
			Effect.forkDetach(),
		);
		// One desk at a time, so the stagger comes from the schedule: an overdue desk waits for the previous rebuild.
		yield* Effect.repeat(desks.maintain, Schedule.spaced("10 minutes")).pipe(Effect.forkDetach);
		const cutOff = yield* cutOffRehires;
		// Hires a restart cut off before their intern was on record start over; old ones are dropped.
		for (const { key, event, at } of yield* interns.pendingHires) {
			yield* interns.dropPendingHire(key);
			if (Date.now() - at > 15 * 60_000) continue;
			yield* Effect.logInfo(`replaying a hire a restart cut off (${key})`);
			yield* route(JSON.parse(event) as MessageEvent).pipe(
				Effect.catchCause((cause) => Effect.logError("replaying a hire failed", cause)),
				Effect.forkDetach(),
			);
		}
		// Leaves wait on a timer, and a leave row is in the database, so a deploy wakes them on time.
		yield* Effect.repeat(
			wakeDue.pipe(Effect.catchCause((cause) => Effect.logError("waking interns on leave failed", cause))),
			Schedule.spaced("20 seconds"),
		).pipe(Effect.forkDetach);
		for (const intern of (yield* interns.working).filter((i) => !cutOff.has(i.number))) {
			yield* Effect.logInfo(`rejoining ${badge(personaOf(intern))} after a restart`);
			// Teammates are hired without a seat, so they rejoin without one; waiting for a seat would leave the run Pi
			// Durable already resumed with no desk, and its HR tools would answer "Nobody is listening".
			yield* (isTeammate(intern) ? shift(intern, undefined) : withSeat(shift(intern, undefined))).pipe(
				Effect.catchCause((cause) => Effect.logError("rejoining a shift failed", cause)),
				Effect.forkDetach(),
			);
		}
	});
