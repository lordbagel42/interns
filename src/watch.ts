import { Effect, Schedule } from "effect";
import type { SlackError } from "./slack.ts";

/** The parts of the Slack service the watch uses. */
type Slack = {
	readonly channels: () => Effect.Effect<ReadonlyArray<{ readonly id: string; readonly member: boolean }>, SlackError>;
	readonly offLimits: (channel: string) => Effect.Effect<boolean>;
	readonly join: (channel: string) => Effect.Effect<void>;
};

/** How often the sweep looks for public channels HR is not in yet. */
const EVERY = "5 minutes";
/** A pause between joins, so a workspace with hundreds of channels does not trip Slack's rate limit. */
const BETWEEN = "250 millis";

/**
 * The channel watch: HR is a member of every public channel, so "hey intern, do this" reaches it in any of them, the way
 * hackclub/orpheus-bot notices a haiku wherever one is posted. A message in a channel HR is in arrives as an event, so
 * nothing else changes: the route hires from it as it always does. Announcement channels stay out.
 */
export const makeWatch = (slack: Slack) => {
	/** Channels a sweep already joined, so a second sweep costs nothing for them. */
	const joined = new Set<string>();

	/** One pass: join every public channel HR is not in yet. A channel made since the last pass gets the next one. */
	const sweep = () =>
		Effect.gen(function* () {
			const all = yield* slack.channels();
			let joins = 0;
			for (const channel of all) {
				if (channel.member || joined.has(channel.id)) continue;
				if (yield* slack.offLimits(channel.id)) continue;
				// Marked before the join: a channel that refuses this time is not retried on every sweep.
				joined.add(channel.id);
				yield* slack.join(channel.id);
				joins++;
				yield* Effect.sleep(BETWEEN);
			}
			return { channels: all.length, joins };
		});

	/** Sweeps now, then every few minutes, for as long as the front desk runs. */
	const run = Effect.suspend(sweep).pipe(
		Effect.tap(({ channels, joins }) => Effect.logInfo(`channel watch: ${channels} public channels, ${joins} joined`)),
		Effect.catchCause((cause) => Effect.logError("a channel watch sweep failed", cause)),
		Effect.repeat(Schedule.spaced(EVERY)),
	);

	return { sweep, run };
};
