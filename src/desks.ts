import { Effect, Result, Semaphore } from "effect";
import { AppConfig } from "./config.ts";
import { type Desk, type Intern, Interns, personaOf } from "./db.ts";
import { Office, type OfficeError } from "./office.ts";
import { badge } from "./persona.ts";
import { Slack } from "./slack.ts";

/** The desks (Sprites) interns work at: HR claims one for each hire, and furnishes missing ones at boot. */
export const makeDesks = Effect.gen(function* () {
	const { maxInterns, maintenanceHours } = yield* AppConfig;
	const interns = yield* Interns;
	const office = yield* Office;
	const slack = yield* Slack;

	const deskNames = Array.from({ length: maxInterns }, (_, i) => `intern-desk-${i + 1}`);
	const deskLock = yield* Semaphore.make(1);
	/** Desks whose golden checkpoint is being made again; nobody can claim them meanwhile. */
	const refreshing = new Set<string>();
	const refreshLock = yield* Semaphore.make(1);

	/** Tells a retired intern's thread that their desk `what` (went to someone, or out of order) and their demos are gone. */
	const tellEvicted = (intern: Intern, desk: string, what: string) =>
		Effect.gen(function* () {
			const url = yield* office.url(desk);
			yield* slack
				.post(
					intern.channel,
					intern.threadTs,
					`:package: ${intern.name}'s desk just ${what}, so anything ${intern.name} left running there${url ? ` (like ${url})` : ""} is offline now. Rehire ${intern.name} in this thread and they'll set it back up.`,
				)
				.pipe(Effect.ignore);
		});

	/**
	 * Desks whose wipe just failed, until when HR skips them: a Sprite can wedge on Fly's side, and then every call to
	 * it fails with a 502 after about 40 seconds, so each hire sent there would fail too.
	 */
	const unreachable = new Map<string, number>();

	/**
	 * Takes a desk for intern `number` and wipes it back to its golden checkpoint: an empty one, or else the one whose
	 * occupant was fired longest ago, who retires and loses their files. Never someone who is working. Waits while every
	 * desk is busy or still being set up, and runs `onWait` once if it has to. When a wipe fails, it sets that desk
	 * aside for a while and takes another; it fails only when no other desk is left to try.
	 */
	const claimDesk = Effect.fn("Hr.claimDesk")(function* (number: number, onWait: Effect.Effect<void>) {
		let waited = false;
		const tried = new Set<string>();
		let failed: OfficeError | undefined;
		while (true) {
			const claimed = yield* deskLock.withPermits(1)(
				Effect.gen(function* () {
					const desks = yield* interns.desks;
					const everyone = yield* interns.all;
					const people = new Map(everyone.map((i) => [i.number, i]));
					const at = (d: Desk) => (d.occupant === null ? undefined : people.get(d.occupant));
					// A team shares one desk: it stays busy while anyone at it is still working. An intern on leave keeps
					// no desk: the desk is free to take, and the intern's leave is in the database instead.
					const busy = new Set(everyone.filter((i) => i.status === "working").map((i) => i.sprite));
					const untried = desks.filter(
						(d) => !busy.has(d.name) && !refreshing.has(d.name) && d.outOfOrder === null && !tried.has(d.name),
					);
					const healthy = untried.filter((d) => (unreachable.get(d.name) ?? 0) <= Date.now());
					// Set-aside desks are a last resort before waiting, in case they came back; after a failed wipe, none.
					const free = healthy.length > 0 || failed ? healthy : untried;
					if (free.length === 0 && failed) return "give up" as const;
					const pick =
						free.find((d) => at(d) === undefined) ??
						free.toSorted((x, y) => (at(x)?.firedAt ?? 0) - (at(y)?.firedAt ?? 0))[0];
					if (!pick) return undefined;
					const previous = at(pick);
					const evicted = previous && previous.number !== number ? previous : undefined;
					if (evicted) {
						// An intern on leave keeps the leave, not the desk: their row and their wake are in the database.
						if (evicted.status !== "on_leave") {
							yield* interns.update(evicted.number, { status: "retired" });
							yield* Effect.logInfo(`${badge(personaOf(evicted))} retired; ${pick.name} goes to #${number}`);
						} else
							yield* Effect.logInfo(
								`${pick.name} goes to #${number}; on-leave ${badge(personaOf(evicted))} wakes elsewhere`,
							);
					}
					yield* interns.saveDesk({ ...pick, occupant: number });
					return { desk: pick, evicted };
				}),
			);
			if (claimed === "give up") return yield* Effect.fail(failed as OfficeError);
			if (claimed) {
				const { desk } = claimed;
				// The evicted intern's demos lived on that desk; tell their thread before the desk is wiped.
				if (claimed.evicted && claimed.evicted.status !== "on_leave")
					yield* tellEvicted(claimed.evicted, desk.name, `went to Intern #${number.toLocaleString("en-US")}`);
				const wiped = yield* office.resetDesk(desk.name, desk.golden).pipe(Effect.result);
				if (Result.isSuccess(wiped)) {
					unreachable.delete(desk.name);
					return desk;
				}
				failed = wiped.failure;
				tried.add(desk.name);
				unreachable.set(desk.name, Date.now() + 10 * 60_000);
				yield* Effect.logWarning(`wiping ${desk.name} for #${number} failed, trying another desk: ${failed.message}`);
				yield* deskLock.withPermits(1)(
					Effect.gen(function* () {
						const now = (yield* interns.desks).find((d) => d.name === desk.name);
						if (now?.occupant === number) yield* interns.saveDesk({ ...now, occupant: null });
					}),
				);
				continue;
			}
			if (!waited) yield* onWait;
			waited = true;
			yield* Effect.sleep("3 seconds");
		}
	});

	/**
	 * Brings a desk set up with an older provision.sh up to date: once nobody works there, takes it out of service, runs
	 * the current provision.sh on its golden checkpoint and saves the result as the new golden. The fired intern still on
	 * it retires, as when their desk goes to a new hire. One desk at a time, so the others keep taking hires.
	 */
	const refresh = (desk: Desk) =>
		Effect.gen(function* () {
			if (yield* office.goldenIsCurrent(desk.name, desk.golden)) return;
			yield* refreshLock.withPermits(1)(
				Effect.gen(function* () {
					/**
					 * The desk as it is when it frees up, taken out of service; undefined while someone works there. An
					 * out-of-order desk is left alone: going back in service refreshes it.
					 */
					const takeOut = deskLock.withPermits(1)(
						Effect.gen(function* () {
							const now = (yield* interns.desks).find((d) => d.name === desk.name) ?? desk;
							const everyone = yield* interns.all;
							if (now.outOfOrder !== null) return "out of order" as const;
							if (everyone.some((i) => i.status === "working" && i.sprite === now.name)) return undefined;
							const occupant = everyone.find((i) => i.number === now.occupant && i.status === "fired");
							if (occupant) yield* interns.update(occupant.number, { status: "retired" });
							yield* interns.saveDesk({ ...now, occupant: null });
							refreshing.add(now.name);
							return now;
						}),
					);
					let now = yield* takeOut;
					while (!now) {
						yield* Effect.sleep("30 seconds");
						now = yield* takeOut;
					}
					if (now === "out of order") return;
					yield* Effect.logInfo(`${desk.name} has an older setup; running provision.sh on it again`);
					const golden = yield* office.refreshDesk(now.name, now.golden);
					yield* interns.saveDesk({ name: desk.name, golden, occupant: null });
					yield* Effect.logInfo(`${desk.name} is up to date (golden ${golden})`);
				}).pipe(Effect.ensuring(Effect.sync(() => refreshing.delete(desk.name)))),
			);
		}).pipe(Effect.catchTag("OfficeError", (e) => Effect.logError(`refreshing ${desk.name} failed: ${e.message}`)));

	/**
	 * Makes sure every desk exists and is up to date: creates the missing ones, installs the dev tools, and checkpoints
	 * them as golden. Sprites left over from before desks existed make room as their interns get fired.
	 */
	const furnish = Effect.forEach(
		deskNames,
		(name) =>
			Effect.gen(function* () {
				const existing = (yield* interns.desks).find((d) => d.name === name);
				// An out-of-order desk is refreshed when it goes back into service.
				if (existing) return existing.outOfOrder === null ? yield* refresh(existing) : undefined;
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

	const findDesk = (name: string) =>
		Effect.gen(function* () {
			const desk = (yield* interns.desks).find((d) => d.name === name);
			if (!desk) return yield* Effect.fail(`There is no desk named ${name}. The desks are ${deskNames.join(", ")}.`);
			return desk;
		});
	const since = (at: number | null) => (at === null ? "" : ` since ${new Date(at).toISOString()}`);

	/** Every desk and what is happening at it, one line each. */
	const report = Effect.gen(function* () {
		const everyone = yield* interns.all;
		const who = (i: Intern) => badge(personaOf(i));
		return (yield* interns.desks)
			.map((d) => {
				const working = everyone.filter((i) => i.status === "working" && i.sprite === d.name);
				const fired = everyone.find((i) => i.number === d.occupant && i.status === "fired");
				const state =
					d.outOfOrder !== null
						? `out of order${since(d.outOfOrderSince)}: ${d.outOfOrder}`
						: refreshing.has(d.name)
							? "being set up again with the current provision.sh"
							: working.length > 0
								? `busy: ${working.map(who).join(", ")} working`
								: fired
									? `free; ${who(fired)} was fired and their files are still on it until the next hire`
									: "free";
				return `${d.name}: ${state}`;
			})
			.join("\n");
	});

	/**
	 * Takes a free desk out of order so no hire or rehire lands on it, such as while Amp tests on it. The fired intern
	 * whose files are on it retires, as when their desk goes to a new hire. Fails while anyone works there.
	 */
	const outOfOrder = (name: string, note: string) =>
		deskLock
			.withPermits(1)(
				Effect.gen(function* () {
					const desk = yield* findDesk(name);
					if (desk.outOfOrder !== null)
						return yield* Effect.fail(
							`${name} is already out of order${since(desk.outOfOrderSince)}: ${desk.outOfOrder}. Take another desk, or put it back in service first if that work is over.`,
						);
					// At most one desk is out of order, so hires always have the others.
					const other = (yield* interns.desks).find((d) => d.outOfOrder !== null);
					if (other)
						return yield* Effect.fail(
							`${other.name} is already out of order${since(other.outOfOrderSince)}: ${other.outOfOrder}. Only one desk may be out of order at a time, so interns keep somewhere to work. If its note says that work is yours, use that desk; otherwise wait until it's back in service.`,
						);
					if (refreshing.has(name))
						return yield* Effect.fail(
							`${name} is being set up again; try again in a few minutes or take another desk.`,
						);
					const everyone = yield* interns.all;
					const working = everyone.filter((i) => i.status === "working" && i.sprite === name);
					if (working.length > 0)
						return yield* Effect.fail(
							`${working.map((i) => badge(personaOf(i))).join(", ")} is working at ${name}. Take another desk, or wait until the shift ends.`,
						);
					// A hire claims the desk before the intern starts working there; until then only `occupant` shows it.
					const occupant = everyone.find((i) => i.number === desk.occupant);
					if (
						desk.occupant !== null &&
						occupant?.status !== "fired" &&
						occupant?.status !== "retired" &&
						occupant?.status !== "on_leave"
					)
						return yield* Effect.fail(
							`${name} is being set up for Intern #${desk.occupant.toLocaleString("en-US")}. Take another desk, or wait until that shift ends.`,
						);
					const fired = occupant?.status === "fired" ? occupant : undefined;
					if (fired) yield* interns.update(fired.number, { status: "retired" });
					yield* interns.saveDesk({ ...desk, occupant: null });
					yield* interns.setOutOfOrder(name, note);
					yield* Effect.logInfo(`${name} is out of order: ${note}`);
					return fired;
				}),
			)
			.pipe(
				Effect.tap((fired) => (fired ? tellEvicted(fired, name, "went out of order") : Effect.void)),
				Effect.map(
					(fired) =>
						`${name} is out of order; HR assigns nobody to it until it goes back in service.${fired ? ` ${badge(personaOf(fired))}'s files were on it; they retired, so a rehire gets another desk.` : ""}`,
				),
			);

	/** Puts an out-of-order desk back in service. The next hire there wipes it back to its golden checkpoint first. */
	const backInService = (name: string) =>
		Effect.gen(function* () {
			const desk = yield* deskLock.withPermits(1)(
				Effect.gen(function* () {
					const desk = yield* findDesk(name);
					if (desk.outOfOrder === null) return yield* Effect.fail(`${name} isn't out of order.`);
					yield* interns.setOutOfOrder(name, null);
					return desk;
				}),
			);
			yield* Effect.logInfo(`${name} is back in service`);
			// Skipped while it was out of order.
			yield* refresh(desk).pipe(Effect.forkDetach());
			return `${name} is back in service. The next intern there gets it wiped back to its golden checkpoint first.`;
		});

	/**
	 * Rebuilds the free desk whose Sprite is oldest, once it is older than DESK_MAINTENANCE_HOURS: takes it out of order,
	 * deletes the Sprite and sets a new one up, then puts it back in service. Sprites wedge after enough checkpoint
	 * restores (502s, stuck cold), and a fresh one doesn't. One desk per call and never while another desk is out of
	 * order, so at least one stays in service. A failed rebuild leaves the desk out of order with the error in its note.
	 */
	const MAINTENANCE = "maintenance: HR is rebuilding this desk's Sprite from scratch";
	const maintain = Effect.gen(function* () {
		if (maintenanceHours <= 0) return;
		const desks = yield* interns.desks;
		const rebuild = (name: string) =>
			Effect.gen(function* () {
				yield* Effect.logInfo(`${name} is down for maintenance; rebuilding its Sprite`);
				const golden = yield* office.setUpDesk(name).pipe(
					Effect.catchTags({
						OfficeError: (e) => Effect.succeed(e),
						NoDesk: (e) => Effect.succeed(new Error(e.message)),
					}),
				);
				if (typeof golden !== "string") {
					yield* Effect.logError(`rebuilding ${name} for maintenance failed; it stays out of order: ${golden.message}`);
					return yield* interns.setOutOfOrder(name, `maintenance rebuild failed: ${golden.message.slice(0, 500)}`);
				}
				yield* interns.saveDesk({ name, golden, occupant: null });
				yield* interns.setOutOfOrder(name, null);
				yield* Effect.logInfo(`${name} is back in service after maintenance (golden ${golden})`);
			});
		// A restart cut this rebuild off; start it over.
		const cutOff = desks.find((d) => d.outOfOrder === MAINTENANCE);
		if (cutOff) return yield* rebuild(cutOff.name);
		if (desks.some((d) => d.outOfOrder !== null) || desks.length < 2) return;
		const everyone = yield* interns.all;
		const busy = new Set(everyone.filter((i) => i.status === "working").map((i) => i.sprite));
		const due = [];
		for (const d of desks.filter((d) => !busy.has(d.name) && !refreshing.has(d.name))) {
			const created = yield* office.createdAt(d.name);
			if (Date.now() - created >= maintenanceHours * 3_600_000) due.push({ d, created });
		}
		// Empty desks first, then the oldest Sprite; a fired intern's leftover files go as when the desk is next claimed.
		due.sort((x, y) => Number(x.d.occupant !== null) - Number(y.d.occupant !== null) || x.created - y.created);
		for (const { d } of due) {
			// Fails when a hire claimed it or someone took it out of order meanwhile; then try the next.
			if (Result.isSuccess(yield* outOfOrder(d.name, MAINTENANCE).pipe(Effect.result))) return yield* rebuild(d.name);
		}
	}).pipe(
		Effect.withSpan("Hr.maintainDesks"),
		Effect.catchCause((cause) => Effect.logError("desk maintenance failed", cause)),
	);

	return { claimDesk, furnish, report, outOfOrder, backInService, maintain };
});
