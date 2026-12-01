import { randomUUID } from "node:crypto";
import { Effect, Option, type Queue, Ref } from "effect";
import { AppConfig } from "./config.ts";
import { type Intern, Interns, personaOf } from "./db.ts";
import { badge } from "./persona.ts";
import { Slack } from "./slack.ts";

/** The line for a desk when every seat is taken, and the "Let go" buttons that make room. */
export const makeWaitlist = (hr: {
	/** How many interns hold a seat now. */
	readonly onShift: Ref.Ref<number>;
	/** Interns who handed in and are only sticking around. */
	readonly lingering: ReadonlyMap<number, Queue.Queue<string>>;
	/** When each working intern's current stint began. */
	readonly stints: ReadonlyMap<number, number>;
	readonly dismiss: (intern: Intern, because: string) => Effect.Effect<void>;
}) =>
	Effect.gen(function* () {
		const { maxInterns, access } = yield* AppConfig;
		const interns = yield* Interns;
		const slack = yield* Slack;
		const { onShift, lingering, stints, dismiss } = hr;

		/** Open waitlist messages, by the one-time code in their buttons. */
		const waiting = new Map<string, { userId: string; channel: string; ts: string }>();
		/**
		 * When every seat is taken, tells the requester they're next in line and offers a "Let go" button per working
		 * intern. Returns the effect that closes the offer once a seat opens. Slack's click events can't be authenticated
		 * without the app's signing secret, so each offer carries a one-time code only people in the thread can see.
		 */
		const waitlist = Effect.fn("Hr.waitlist")(function* (channel: string, threadTs: string, userId: string) {
			if ((yield* Ref.get(onShift)) < maxInterns) return Effect.void;
			// An intern who handed in and is only sticking around gives up their desk before anyone has to wait.
			const [idle] = lingering.keys();
			const done = idle === undefined ? Option.none() : yield* interns.byNumber(idle);
			if (Option.isSome(done)) {
				yield* dismiss(done.value, "to make room for another intern");
				return Effect.void;
			}
			// Guests off the whitelist wait their turn; only people on it may let someone else's intern go.
			const working = access.whitelisted(userId) ? yield* interns.working : [];
			const nonce = randomUUID();
			const rows = yield* Effect.forEach(working, (i) =>
				Effect.gen(function* () {
					const minutes = Math.round((Date.now() - (stints.get(i.number) ?? i.hiredAt)) / 60_000);
					const link = yield* slack.permalink(i.channel, i.threadTs);
					const where = link ? ` · <${link}|their thread>` : "";
					return {
						type: "section" as const,
						text: { type: "mrkdwn" as const, text: `*${badge(personaOf(i))}* · on the clock ${minutes}m${where}` },
						accessory: {
							type: "button" as const,
							action_id: "let_go",
							style: "danger" as const,
							text: { type: "plain_text" as const, text: `Let ${i.name} go` },
							value: `${nonce}:${i.number}`,
							confirm: {
								title: { type: "plain_text" as const, text: `Let ${i.name} go?` },
								text: { type: "mrkdwn" as const, text: "They stop mid-task and get fired. Their desk goes to you." },
								confirm: { type: "plain_text" as const, text: "Let them go" },
								deny: { type: "plain_text" as const, text: "Keep them" },
							},
						},
					};
				}),
			);
			const text =
				working.length > 0
					? "All interns are busy. You're next in line, or let one of them go to make room."
					: "All interns are busy. You're next in line.";
			const ts = yield* slack
				.postBlocks(channel, threadTs, text, [{ type: "section", text: { type: "mrkdwn", text } }, ...rows])
				.pipe(Effect.orElseSucceed(() => ""));
			waiting.set(nonce, { userId, channel, ts });
			return Effect.suspend(() =>
				waiting.delete(nonce) ? slack.update(channel, ts, "A desk opened up. Onboarding now.") : Effect.void,
			);
		});

		/** A "Let go" button click from a waitlist message. Returns at once. */
		const letGo = ({
			nonce,
			number,
			userId,
			responseUrl,
		}: {
			nonce: string;
			number: number;
			userId: string;
			responseUrl: string | undefined;
		}) =>
			Effect.gen(function* () {
				// A click that does nothing says why, privately to whoever clicked.
				const refuse = (text: string) =>
					Effect.gen(function* () {
						yield* Effect.logInfo(`let go of #${number} by ${userId} refused: ${text}`);
						// Clicks aren't signed, so only ever answer to Slack itself.
						if (!responseUrl?.startsWith("https://hooks.slack.com/")) return;
						yield* Effect.tryPromise(() =>
							fetch(responseUrl, {
								method: "POST",
								headers: { "content-type": "application/json" },
								body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
							}),
						).pipe(Effect.ignore);
					});
				const offer = waiting.get(nonce);
				if (!offer)
					return yield* refuse(
						"This offer has expired: a desk already opened up, or HR restarted since. If you're still waiting for an intern, ask again.",
					);
				// Only the person waiting can trade someone else's intern for a desk.
				if (offer.userId !== userId || !access.whitelisted(userId))
					return yield* refuse(`Only <@${offer.userId}>, who's waiting for a desk, can let an intern go here.`);
				const intern = yield* interns.byNumber(number);
				if (Option.isNone(intern) || intern.value.status !== "working")
					return yield* refuse("That intern has already left; a desk should open up for you shortly.");
				waiting.delete(nonce);
				const who = badge(personaOf(intern.value));
				yield* slack.update(offer.channel, offer.ts, `<@${userId}> let ${who} go to make room. Onboarding now.`);
				yield* dismiss(intern.value, "to make room for another intern");
			}).pipe(
				Effect.catchCause((cause) => Effect.logError("letting an intern go failed", cause)),
				Effect.forkDetach(),
				Effect.asVoid,
			);

		return { waitlist, letGo };
	});
