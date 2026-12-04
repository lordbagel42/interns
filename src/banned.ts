import { Effect } from "effect";
import { AppConfig } from "./config.ts";
import { Interns } from "./db.ts";
import { callsHR, type MessageEvent, Slack } from "./slack.ts";

/**
 * BANNED_USERS get nothing from HR or its interns: no hires or rehires, and no replies reach an intern. HR declines
 * politely when they address it or an intern's thread, and ignores the rest of what they say. Returns what HR did with
 * the message, or undefined when its author is not banned.
 */
export const makeBanGate = Effect.gen(function* () {
	const { access } = yield* AppConfig;
	const interns = yield* Interns;
	const slack = yield* Slack;
	return Effect.fn("Hr.banGate")(function* (event: MessageEvent, user: string, threadTs: string) {
		if (!access.banned(user)) return undefined;
		const text = event.text ?? "";
		const addressed =
			event.channel_type === "im" ||
			event.type === "app_mention" ||
			callsHR(text, event.slackText ?? text, slack.botUserId) ||
			(event.thread_ts !== undefined && (yield* interns.inThread(event.channel, event.thread_ts)).length > 0);
		if (!addressed || !(yield* slack.confirm(event))) return "banned user: ignored";
		yield* slack
			.post(
				event.channel,
				threadTs,
				"Sorry, Intern HR can't take requests from you any more, so no intern will act on this.",
			)
			.pipe(Effect.ignore);
		return "banned user: declined";
	});
});
