import { randomUUID } from "node:crypto";
import { Effect, Option, Redacted } from "effect";
import { AppConfig } from "./config.ts";
import { type Intern, personaOf } from "./db.ts";
import { type Issue, Office } from "./office.ts";
import { badge } from "./persona.ts";
import { Slack } from "./slack.ts";

/** Bug reports for the maintainers; `stints` says when each working intern's current stint began. */
export const makeReporter = (watchUrl: (intern: Intern) => string, stints: ReadonlyMap<number, number>) =>
	Effect.gen(function* () {
		const { feedbackUrl } = yield* AppConfig;
		const office = yield* Office;
		const slack = yield* Slack;

		/**
		 * Sends a bug report about an intern's shift with its Sprite's health to the maintainers: the intern's own, or
		 * raygen's BUGREPORT, whose `instructions` are raygen's words for the maintainers.
		 */
		const report = (
			about: Intern | { readonly channel: string; readonly threadTs: string },
			issue: Issue,
			source: "intern" | "bugreport",
			instructions?: string,
		) =>
			Effect.gen(function* () {
				if (Option.isNone(feedbackUrl)) return undefined;
				const id = `intern-bug-${randomUUID().slice(0, 8)}`;
				const intern = "number" in about ? about : undefined;
				const diagnostics = intern
					? yield* office.diagnose(intern.sprite).pipe(
							Effect.timeout("20 seconds"),
							Effect.orElseSucceed(() => "(the Sprite did not answer)"),
						)
					: undefined;
				const body = {
					id,
					source,
					instructions,
					title: issue.title.slice(0, 200),
					details: issue.details.slice(-8000),
					slackThread: yield* slack.permalink(about.channel, about.threadTs),
					...(intern && {
						intern: badge(personaOf(intern)),
						sprite: intern.sprite,
						conversationId: intern.conversationId,
						requester: intern.requester,
						transcript: watchUrl(intern),
						status: intern.status,
						minutesIntoShift: stints.has(intern.number)
							? Math.round((Date.now() - (stints.get(intern.number) as number)) / 60_000)
							: null,
						diagnostics,
					}),
				};
				yield* Effect.tryPromise(async (signal) => {
					const res = await fetch(Redacted.value(feedbackUrl.value), {
						method: "POST",
						headers: { "content-type": "application/json", "idempotency-key": id },
						body: JSON.stringify(body),
						signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
					});
					if (!res.ok) throw new Error(`HTTP ${res.status}`);
				});
				yield* Effect.logInfo(`${intern ? badge(personaOf(intern)) : "a maintainer"} reported ${id}: ${body.title}`);
				return id;
			}).pipe(
				Effect.tapCause((cause) => Effect.logError("sending a bug report failed", cause)),
				Effect.orElseSucceed(() => undefined),
			);

		return report;
	});
