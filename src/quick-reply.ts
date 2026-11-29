import { Effect } from "effect";
import { QUICK_REPLY_PROMPT, QuickReply, STINT_START, transcript } from "./briefs.ts";
import { type Intern, personaOf } from "./db.ts";
import { Llm } from "./llm.ts";
import { Mailroom } from "./mailroom.ts";
import { Office } from "./office.ts";
import type { ContextLine } from "./slack.ts";
import { toolTitle } from "./timeline.ts";

export const makeQuickReply = Effect.gen(function* () {
	const llm = yield* Llm;
	const office = yield* Office;
	const mailroom = yield* Mailroom;

	/** What a busy intern answers right away to a thread reply, from its task and recent steps; "" for nothing. */
	const quickReply = (intern: Intern, who: string, text: string, lines: ReadonlyArray<ContextLine>) =>
		Effect.gen(function* () {
			const steps = yield* office.timeline(intern.conversationId).pipe(Effect.orElseSucceed(() => []));
			const stint = steps.slice(steps.findLastIndex((st) => st.kind === "input" && STINT_START.test(st.text)));
			const task = stint[0]?.kind === "input" ? stint[0].text.slice(0, 1500) : "";
			const activity = stint
				.slice(1)
				.filter((st) => st.kind !== "thinking")
				.slice(-15)
				.map((st) =>
					st.kind === "tool"
						? `- ${toolTitle(st.name, st.args)}${st.status === "running" ? ` (running for ${Math.round((Date.now() - st.at) / 1000)}s)` : ""}`
						: `- ${st.kind === "input" ? "got" : "wrote"}: ${st.text.slice(0, 300)}`,
				)
				.join("\n");
			const said = stint
				.flatMap((st) =>
					st.kind === "text"
						? [st.text]
						: st.kind === "tool" && st.name === "say"
							? [String((st.args as { text?: unknown })?.text ?? "")]
							: [],
				)
				.slice(-4)
				.map((t) => `- ${t.slice(0, 300)}`)
				.join("\n");
			const email = mailroom.address(personaOf(intern));
			const { reply } = yield* llm.json(
				QuickReply,
				QUICK_REPLY_PROMPT,
				`You are ${intern.name}, Intern #${intern.number}. Your quirk: ${intern.quirk}.${email ? ` Your email address: ${email} (it only receives mail).` : ""}\n\nWhat you said lately, in your own words:\n${said || "(nothing yet)"}\n\nYour task:\n${task}\n\nYour recent activity, oldest first:\n${activity || "(just started)"}\n\nThe thread, oldest first:\n${transcript(lines)}\n\nNew message from ${who}:\n${text}`,
			);
			return reply.trim().slice(0, 600);
		}).pipe(Effect.orElseSucceed(() => ""));

	return quickReply;
});
