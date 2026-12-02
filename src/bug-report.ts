import { randomUUID } from "node:crypto";
import { Effect, Option, Redacted } from "effect";
import { EXIT_INTERVIEW_PROMPT, ExitReport, STINT_START, transcript } from "./briefs.ts";
import { AppConfig } from "./config.ts";
import { type Intern, Interns, personaOf } from "./db.ts";
import { Llm } from "./llm.ts";
import { type Issue, Office } from "./office.ts";
import { badge } from "./persona.ts";
import { type MessageEvent, Slack } from "./slack.ts";
import { describeStep, statsOf } from "./timeline.ts";

/** BUGREPORT works for the maintainer plus anyone in BUGREPORT_USERS: theirs, anywhere HR can see it, files a bug report. */
export const canBugreport = (user: string, maintainer: string, extra: ReadonlyArray<string>) =>
	user === maintainer || extra.includes(user);

/** Bug reports for the maintainers; `stints` says when each working intern's current stint began. */
export const makeReporter = (watchUrl: (intern: Intern) => string, stints: ReadonlyMap<number, number>) =>
	Effect.gen(function* () {
		const { feedbackUrl, exitReportUrl } = yield* AppConfig;
		const llm = yield* Llm;
		const office = yield* Office;
		const slack = yield* Slack;
		const interns = yield* Interns;

		/**
		 * Sends a bug report about an intern's shift with its Sprite's health to the maintainers: the intern's own, or
		 * raygen's BUGREPORT, whose `instructions` are raygen's words for the maintainers. A fired intern's exit report goes
		 * to its own webhook, without diagnostics: the desk may already belong to the next intern.
		 */
		const report = (
			about: Intern | { readonly channel: string; readonly threadTs: string },
			issue: Issue,
			source: "intern" | "bugreport" | "exit",
			instructions?: string,
		) =>
			Effect.gen(function* () {
				const url = source === "exit" ? exitReportUrl : feedbackUrl;
				if (Option.isNone(url)) return undefined;
				const id = `intern-${source === "exit" ? "exit" : "bug"}-${randomUUID().slice(0, 8)}`;
				const intern = "number" in about ? about : undefined;
				const diagnostics =
					intern && source !== "exit"
						? yield* office.diagnose(intern.sprite).pipe(
								Effect.timeout("20 seconds"),
								Effect.orElseSucceed(() => "(the Sprite did not answer)"),
							)
						: undefined;
				const body = {
					id,
					source,
					instructions,
					followUpTo: issue.followUpTo?.match(/^intern-(?:bug|exit)-[0-9a-f]{8}$/) ? issue.followUpTo : undefined,
					title: issue.title.slice(0, 200),
					details: issue.details.slice(-12_000),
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
					const res = await fetch(Redacted.value(url.value), {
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

		/**
		 * A fired intern's exit report: how the shift went from their side and what in the environment got in their way,
		 * written in their voice from the record of the shift, for the maintainers to fix.
		 */
		const exitInterview = (intern: Intern, ending: string) =>
			Effect.gen(function* () {
				if (Option.isNone(exitReportUrl)) return;
				const steps = yield* office.timeline(intern.conversationId);
				const shift = steps.slice(
					Math.max(
						0,
						steps.findLastIndex((s) => s.kind === "input" && STINT_START.test(s.text)),
					),
				);
				const record = shift
					.filter((s) => s.kind !== "thinking")
					.map(describeStep)
					.join("\n");
				const exit = yield* llm
					.json(
						ExitReport,
						EXIT_INTERVIEW_PROMPT,
						`You are ${intern.name}, Intern #${intern.number}. Your quirk: you ${intern.quirk}.\n\nHow the shift ended: ${ending}\n\nYour stats:\n${statsOf(shift)}\n\nThe record of your shift, oldest first:\n${record.slice(-60_000)}`,
						true,
					)
					.pipe(Effect.retry({ times: 1 }));
				yield* report(
					{ ...intern, status: "fired" },
					{
						title: `Exit report from ${badge(personaOf(intern))}: ${exit.title}`,
						details: `My view:\n${exit.view}\n\nEnvironment issues:\n${exit.issues.trim() || "none"}`,
					},
					"exit",
				);
			}).pipe(
				Effect.tapCause((cause) => Effect.logError("an exit interview failed", cause)),
				Effect.ignore,
			);

		/** A maintainer's BUGREPORT in Slack: everything after the keyword is their instructions for whoever fixes it. */
		const bugreport = (event: MessageEvent) =>
			Effect.gen(function* () {
				const threadTs = event.thread_ts ?? event.ts;
				const current = event.thread_ts ? yield* interns.byThread(event.channel, event.thread_ts) : Option.none();
				const lines = yield* slack.context(event.channel, event.thread_ts);
				const note = (event.text ?? "").replace(/\bBUGREPORT\b:?/g, "").trim();
				const who = yield* slack.userName(event.user as string);
				const id = yield* report(
					Option.getOrElse(current, () => ({ channel: event.channel, threadTs })),
					{
						title: `BUGREPORT from ${who}${note ? `: ${note.split("\n")[0]?.slice(0, 150)}` : ""}`,
						details: `The Slack ${event.thread_ts ? "thread" : "channel"}, oldest first:\n${transcript(lines.slice(-40))}`,
					},
					"bugreport",
					note.slice(0, 4000) || undefined,
				);
				yield* slack.react(event.channel, event.ts, id ? "bug" : "x");
				if (!id)
					yield* slack
						.post(event.channel, threadTs, "Couldn't send that bug report; the front desk's logs say why.")
						.pipe(Effect.ignore);
				return id;
			});

		return { report, bugreport, exitInterview };
	});
