import { Effect, Fiber, Option } from "effect";
import type { RunOutcome } from "./office.ts";

/** How long one stint may run before HR lets the intern go with cause. */
export const SHIFT = "15 minutes";
export const SHIFT_MS = 15 * 60_000;
/** An intern waiting on a GitHub subscription isn't idle: the clock waits with them, up to this long in total. */
export const LISTEN_UNTIL_MS = 45 * 60_000;

/**
 * Runs one stint on the shift clock. Timing out ends it, except while the intern is still `listening` to a GitHub
 * subscription: waiting for a comment on a PR or issue is work, so the clock waits too, up to `ceilingMs`.
 */
export const onShiftClock = <E>(
	work: Effect.Effect<RunOutcome, E>,
	listening: Effect.Effect<boolean>,
	options: {
		readonly shiftMs?: number;
		readonly ceilingMs?: number;
		/** Runs each time the clock decides to wait; for the log line. */
		readonly waiting?: Effect.Effect<void>;
	} = {},
) => {
	const shiftMs = options.shiftMs ?? SHIFT_MS;
	const ceilingMs = options.ceilingMs ?? LISTEN_UNTIL_MS;
	return Effect.gen(function* () {
		const fiber = yield* Effect.forkChild(work);
		const start = Date.now();
		while (true) {
			const done = yield* Fiber.await(fiber).pipe(Effect.timeoutOption(shiftMs));
			if (Option.isSome(done)) return yield* Fiber.join(fiber);
			const waits = yield* listening.pipe(Effect.orElseSucceed(() => false));
			if (!waits || Date.now() - start >= ceilingMs) {
				yield* Fiber.interrupt(fiber);
				return {
					ok: false,
					lastAnswer: undefined,
					reason: waits ? "ran out of time while waiting on GitHub" : "ran out of time",
				} satisfies RunOutcome;
			}
			yield* (options.waiting ?? Effect.void).pipe(Effect.ignore);
		}
	});
};
