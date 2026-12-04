import { Effect, Option, Queue } from "effect";
import { type Intern, Interns, personaOf } from "./db.ts";
import { Office } from "./office.ts";
import { badge } from "./persona.ts";
import { type MessageEvent, Slack } from "./slack.ts";

/** Interns' messages outside their own thread: the message and unsend tools, and where replies to them come from. */
export const makeElsewhere = Effect.gen(function* () {
	const slack = yield* Slack;
	const interns = yield* Interns;
	const office = yield* Office;

	/** Threads and DMs where an intern posted with the message tool, by channel:ts (or channel:dm), so replies reach them. */
	const elsewhere = new Map<string, number>();
	/** Every message each intern posted this process, as channel:ts, oldest first, so they can unsend their own. */
	const posted = new Map<number, Array<string>>();
	const remember = (intern: Intern, channel: string, ts: string) => {
		if (!ts) return;
		const list = posted.get(intern.number) ?? [];
		list.push(`${channel}:${ts}`);
		posted.set(intern.number, list);
	};
	/** Remembers a message the intern posted with slack_api's chat.postMessage, so unsend can delete it too. */
	const rememberPost = (intern: Intern, method: string) => (response: unknown) =>
		Effect.sync(() => {
			const { channel, ts } = (response ?? {}) as { channel?: unknown; ts?: unknown };
			if (method === "chat.postMessage" && typeof channel === "string" && typeof ts === "string")
				remember(intern, channel, ts);
		});
	/** The unsend tool: deletes one of the intern's own messages, by its Slack link or "last". */
	const unsend = (intern: Intern, target: string) =>
		Effect.gen(function* () {
			const mine = posted.get(intern.number) ?? [];
			const link = /archives\/([A-Z0-9]+)\/p(\d{10})\.?(\d{6})/.exec(target);
			const key =
				target.trim().toLowerCase() === "last" ? mine.at(-1) : link ? `${link[1]}:${link[2]}.${link[3]}` : undefined;
			if (!key) return 'Give a Slack link to the message, or "last" for your most recent message.';
			const index = mine.lastIndexOf(key);
			if (index < 0) return "That is not a message you posted on this shift, so you cannot delete it.";
			const [channel, ts] = key.split(":") as [string, string];
			yield* slack.remove(channel, ts);
			mine.splice(index, 1);
			yield* Effect.logInfo(`${badge(personaOf(intern))} unsent ${key}`);
			return "Deleted.";
		}).pipe(Effect.catch((e) => Effect.succeed(`Slack did not delete it: ${e.message}`)));
	/** Messages each intern posted outside their thread this process, to keep one from spamming the workspace. */
	const sentElsewhere = new Map<number, number>();
	/** The person in each DM an intern opened, by the DM's D… ID. */
	const dmWith = new Map<string, string>();
	/** The message tool: posts where `to` points, as the intern, and remembers it so replies come back. */
	const postElsewhere = (intern: Intern, to: string, text: string) =>
		Effect.gen(function* () {
			const sent = sentElsewhere.get(intern.number) ?? 0;
			if (sent >= 40) return "You have posted 40 messages outside your thread already. Stop and use say.";
			const link = /archives\/([A-Z0-9]+)(?:\/p(\d{10})(\d{6}))?(?:.*[?&]thread_ts=(\d+\.\d+))?/.exec(to);
			const id =
				/^<?[@#]?([CGDU][A-Z0-9]{8,})(?:\|[^>]*)?>?$/.exec(to.trim())?.[1] ??
				/\/(?:team|channels)\/([CGU][A-Z0-9]{8,})/.exec(to)?.[1];
			let channel: string | undefined;
			let threadTs: string | undefined;
			if (link) {
				channel = link[1] as string;
				threadTs = link[4] ?? (link[2] ? `${link[2]}.${link[3]}` : undefined);
			} else if (id) channel = id;
			else channel = yield* slack.findUser(to);
			// An org-wide install can't post to a DM by its D… ID, only by the person's user ID.
			channel = (channel && dmWith.get(channel)) ?? channel;
			if (!channel)
				return `HR doesn't know anyone called "${to}". Use their Slack user ID (U…), which users.info or a mention in a thread shows, or a Slack link.`;
			if (channel === intern.channel && threadTs === intern.threadTs) return "That is your own thread. Use say.";
			const where = yield* slack.send(channel, threadTs, text, personaOf(intern));
			sentElsewhere.set(intern.number, sent + 1);
			remember(intern, where.channel, where.ts);
			elsewhere.set(`${where.channel}:${threadTs ?? where.ts}`, intern.number);
			if (where.channel.startsWith("D")) elsewhere.set(`${where.channel}:dm`, intern.number);
			if (where.channel.startsWith("D") && channel.startsWith("U")) dmWith.set(where.channel, channel);
			yield* Effect.logInfo(`${badge(personaOf(intern))} posted in ${where.channel}:${threadTs ?? where.ts}`);
			const url = yield* slack.permalink(where.channel, where.ts);
			return `Posted${url ? `: ${url}` : ""}. Replies there reach you; answer them with message and this link.`;
		}).pipe(
			Effect.catch((e) =>
				Effect.succeed(
					/not_in_channel|channel_not_found/.test(e.message)
						? "Intern HR is not in that channel, so it cannot post there. Ask a person in the thread to /invite @Intern HR to it, or post somewhere Intern HR already is."
						: `Could not post there: ${e.message}`,
				),
			),
		);

	/**
	 * A reply where an intern posted with the message tool goes to that intern while they're on the clock: to their
	 * mailbox when they linger after handing in, else as a steer. Returns what HR did, or undefined when it is no such reply.
	 */
	const replyElsewhere = (event: MessageEvent, lingering: ReadonlyMap<number, Queue.Queue<string>>) =>
		Effect.gen(function* () {
			const away = elsewhere.get(
				event.thread_ts
					? `${event.channel}:${event.thread_ts}`
					: `${event.channel}:${event.channel_type === "im" ? "dm" : ""}`,
			);
			if (away === undefined) return undefined;
			const intern = Option.getOrUndefined(yield* interns.byNumber(away));
			if (intern?.status !== "working" || !(yield* slack.confirm(event))) return undefined;
			const who = yield* slack.userName(event.user ?? "");
			const url = (yield* slack.permalink(event.channel, event.ts)) ?? event.channel;
			const note = `[Slack, outside your thread] ${who} replied to your message (${url}):\n${event.text ?? ""}\n(Answer with the message tool and that link, if it needs an answer.)`;
			const mailbox = lingering.get(intern.number);
			if (mailbox)
				yield* Queue.offer(
					mailbox,
					`${note}\nYou're still here after handing in: do what it needs, then call hand_in again.`,
				);
			else if (!(yield* office.steer(intern.conversationId, note)))
				return `${badge(personaOf(intern))} could not be steered with a reply elsewhere`;
			yield* slack.react(event.channel, event.ts, "eyes");
			return `reply elsewhere passed to ${badge(personaOf(intern))}`;
		});

	return { elsewhere, replyElsewhere, remember, rememberPost, unsend, postElsewhere };
});
