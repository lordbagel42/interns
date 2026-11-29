import { Effect, Semaphore } from "effect";
import { AppConfig } from "./config.ts";
import { type Desk, Interns, personaOf } from "./db.ts";
import { Office } from "./office.ts";
import { badge } from "./persona.ts";
import { Slack } from "./slack.ts";

/** The desks (Sprites) interns work at: HR claims one for each hire, and furnishes missing ones at boot. */
export const makeDesks = Effect.gen(function* () {
	const { maxInterns } = yield* AppConfig;
	const interns = yield* Interns;
	const office = yield* Office;
	const slack = yield* Slack;

	const deskNames = Array.from({ length: maxInterns }, (_, i) => `intern-desk-${i + 1}`);
	const deskLock = yield* Semaphore.make(1);

	/**
	 * Takes a desk for intern `number`: an empty one, or else the one whose occupant was fired longest ago, who retires
	 * and loses their files. Never someone who is working. Waits while every desk is busy or still being set up, and
	 * runs `onWait` once if it has to.
	 */
	const claimDesk = Effect.fn("Hr.claimDesk")(function* (number: number, onWait: Effect.Effect<void>) {
		let waited = false;
		while (true) {
			const claimed = yield* deskLock.withPermits(1)(
				Effect.gen(function* () {
					const desks = yield* interns.desks;
					const everyone = yield* interns.all;
					const people = new Map(everyone.map((i) => [i.number, i]));
					const at = (d: Desk) => (d.occupant === null ? undefined : people.get(d.occupant));
					// A team shares one desk: it stays busy while anyone at it is still working.
					const busy = new Set(everyone.filter((i) => i.status === "working").map((i) => i.sprite));
					const free = desks.filter((d) => !busy.has(d.name));
					const pick =
						free.find((d) => at(d) === undefined) ??
						free.toSorted((x, y) => (at(x)?.firedAt ?? 0) - (at(y)?.firedAt ?? 0))[0];
					if (!pick) return undefined;
					const previous = at(pick);
					const evicted = previous && previous.number !== number ? previous : undefined;
					if (evicted) {
						yield* interns.update(evicted.number, { status: "retired" });
						yield* Effect.logInfo(`${badge(personaOf(evicted))} retired; ${pick.name} goes to #${number}`);
					}
					yield* interns.saveDesk({ ...pick, occupant: number });
					return { desk: pick, evicted };
				}),
			);
			if (claimed) {
				// The evicted intern's demos lived on that desk; tell their thread before the desk is wiped.
				if (claimed.evicted) {
					const { name, channel, threadTs } = claimed.evicted;
					const url = yield* office.url(claimed.desk.name);
					yield* slack
						.post(
							channel,
							threadTs,
							`:package: ${name}'s desk just went to Intern #${number.toLocaleString("en-US")}, so anything ${name} left running there${url ? ` (like ${url})` : ""} is offline now. Rehire ${name} in this thread and they'll set it back up.`,
						)
						.pipe(Effect.ignore);
				}
				return claimed.desk;
			}
			if (!waited) yield* onWait;
			waited = true;
			yield* Effect.sleep("3 seconds");
		}
	});

	/**
	 * Makes sure every desk exists: creates the missing ones, installs the dev tools, and checkpoints them as golden.
	 * Sprites left over from before desks existed make room as their interns get fired.
	 */
	const furnish = Effect.forEach(
		deskNames,
		(name) =>
			Effect.gen(function* () {
				if ((yield* interns.desks).some((d) => d.name === name)) return;
				while (true) {
					yield* Effect.logInfo(`setting up ${name}`);
					const golden = yield* office.setUpDesk(name).pipe(
						Effect.catchTag("NoDesk", () =>
							deskLock.withPermits(1)(
								Effect.gen(function* () {
									const [legacy] = yield* interns.legacyFired;
									if (!legacy) return yield* Effect.sleep("30 seconds");
									yield* office.destroy(legacy.sprite).pipe(Effect.ignore);
									yield* interns.update(legacy.number, { status: "retired" });
									yield* Effect.logInfo(`retired ${badge(personaOf(legacy))} to make room for ${name}`);
								}),
							),
						),
						Effect.catchTag("OfficeError", (e) =>
							Effect.logError(`setting up ${name} failed: ${e.message}`).pipe(
								Effect.andThen(Effect.sleep("30 seconds")),
							),
						),
					);
					if (golden) {
						yield* interns.saveDesk({ name, golden, occupant: null });
						yield* Effect.logInfo(`${name} is ready (golden ${golden})`);
						return;
					}
				}
			}),
		{ concurrency: "unbounded", discard: true },
	);

	return { claimDesk, furnish };
});
