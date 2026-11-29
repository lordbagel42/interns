import type { MessageRef, MessageStore } from "@openuidev/channels";
import { createSlackUI, library } from "@openuidev/channels/slack";
import { createParser } from "@openuidev/lang-core";
import { type KnownBlock, WebClient } from "@slack/web-api";
import { Context, Effect, Layer, Redacted, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { AppConfig } from "./config.ts";
import { badge, type Persona, portrait } from "./persona.ts";

export class SlackError extends Schema.TaggedError<SlackError>()("SlackError", {
	method: Schema.String,
	message: Schema.String,
}) {}

/** A Slack message event, as much of it as the front desk uses. */
export const MessageEvent = Schema.Struct({
	type: Schema.Literals(["message", "app_mention"]),
	subtype: Schema.optional(Schema.String),
	user: Schema.optional(Schema.String),
	bot_id: Schema.optional(Schema.String),
	text: Schema.optional(Schema.String),
	ts: Schema.String,
	thread_ts: Schema.optional(Schema.String),
	channel: Schema.String,
	channel_type: Schema.optional(Schema.String),
});
export type MessageEvent = typeof MessageEvent.Type;

export const Envelope = Schema.Union([
	Schema.Struct({
		type: Schema.Literal("url_verification"),
		challenge: Schema.String,
	}),
	Schema.Struct({
		type: Schema.Literal("event_callback"),
		event_id: Schema.String,
		api_app_id: Schema.String,
		event: Schema.Unknown,
	}),
]);

export type ContextLine = {
	readonly author: string;
	readonly text: string;
	readonly ts: string;
};

/**
 * Slack, as the Intern HR bot.
 */
export class Slack extends Context.Service<
	Slack,
	{
		readonly botUserId: string;
		/** Posts in a thread, as an intern when `persona` is given, otherwise as HR. Returns the message ts. */
		post(channel: string, threadTs: string, text: string, persona?: Persona): Effect.Effect<string, SlackError>;
		/** Posts a Block Kit message in a thread, as an intern when `persona` is given, otherwise as HR. Returns its ts. */
		postBlocks(
			channel: string,
			threadTs: string,
			text: string,
			blocks: ReadonlyArray<KnownBlock>,
			persona?: Persona,
		): Effect.Effect<string, SlackError>;
		/** Replaces a message's text and blocks; no blocks leaves plain text. */
		update(channel: string, ts: string, text: string, blocks?: ReadonlyArray<KnownBlock>): Effect.Effect<void>;
		react(channel: string, ts: string, name: string): Effect.Effect<void>;
		/** Deletes a message the bot posted. */
		remove(channel: string, ts: string): Effect.Effect<void, SlackError>;
		/** The thread the message is in, or the recent channel history when it is not in a thread, oldest first. */
		context(channel: string, threadTs: string | undefined, limit?: number): Effect.Effect<ReadonlyArray<ContextLine>>;
		/**
		 * Confirms with Slack that a message really exists as the event described it. Intern HR's signing secret is not
		 * readable through any Slack API, so this re-read is how an event is authenticated before anyone gets hired.
		 */
		confirm(event: MessageEvent): Effect.Effect<boolean>;
		userName(id: string): Effect.Effect<string>;
		/** A workspace member's user ID by display name, real name or handle; undefined when nobody matches. */
		findUser(name: string): Effect.Effect<string | undefined>;
		/**
		 * Posts anywhere: in a thread when `threadTs` is given, at the top of a channel otherwise, or in the bot's DM with
		 * a person when `channel` is their user ID. Returns where the message landed.
		 */
		send(
			channel: string,
			threadTs: string | undefined,
			text: string,
			persona?: Persona,
		): Effect.Effect<{ channel: string; ts: string }, SlackError>;
		permalink(channel: string, ts: string): Effect.Effect<string | undefined>;
		/**
		 * Posts a file in a thread from an intern. Images go up privately and are shown in a message as the intern; Slack
		 * file shares can't take a persona, so other files are shared by the Intern HR bot with the intern's name.
		 */
		upload(
			channel: string,
			threadTs: string,
			filename: string,
			data: Uint8Array,
			comment: string,
			persona: Persona,
		): Effect.Effect<void, SlackError>;
		/**
		 * Posts an interactive OpenUI card, compiled from an OpenUI Lang program to Block Kit, as an intern when `persona` is
		 * given, otherwise as HR; with `replace`, the card takes over that message instead. Fails with the program's
		 * errors, without posting, when it doesn't parse.
		 */
		card(
			channel: string,
			threadTs: string,
			program: string,
			persona?: Persona,
			replace?: string,
		): Effect.Effect<string, SlackError>;
		/** A click, input change or form submit on a card: re-renders it in place. Ignores anything that isn't a card's. */
		interact(payload: unknown): Effect.Effect<void>;
	}
>()("interns/Slack") {
	static readonly layer = Layer.effect(
		Slack,
		Effect.gen(function* () {
			const { slackToken } = yield* AppConfig;
			const sql = yield* SqlClient.SqlClient;
			const web = new WebClient(Redacted.value(slackToken), {
				// The default retries for half an hour; a stuck call should fail fast and show up in the logs.
				retryConfig: { retries: 2, maxRetryTime: 10_000 },
				timeout: 15_000,
			});
			const call = <A>(method: string, f: () => Promise<A>) =>
				Effect.tryPromise({
					try: f,
					catch: (e) => new SlackError({ method, message: String(e) }),
				});

			const auth = yield* call("auth.test", () => web.auth.test()).pipe(Effect.orDie);
			const botUserId = auth.user_id ?? "";
			yield* Effect.logInfo(`Slack connected as ${auth.user} (${botUserId}) in ${auth.team}`);

			const names = new Map<string, string>();
			const userName = (id: string) =>
				names.has(id)
					? Effect.succeed(names.get(id) as string)
					: call("users.info", () => web.users.info({ user: id })).pipe(
							Effect.map((r) => r.user?.profile?.display_name || r.user?.real_name || r.user?.name || id),
							Effect.tap((name) => Effect.sync(() => names.set(id, name))),
							Effect.orElseSucceed(() => id),
						);

			/** Every member by lowercased names, refreshed at most every 10 minutes. */
			let members: { at: number; byName: Map<string, string> } = { at: 0, byName: new Map() };
			const findUser = (name: string) =>
				Effect.gen(function* () {
					if (Date.now() - members.at > 600_000) {
						const byName = new Map<string, string>();
						let cursor: string | undefined;
						do {
							const page = yield* call("users.list", () => web.users.list({ limit: 200, cursor }));
							for (const u of page.members ?? [])
								if (u.id && !u.deleted)
									for (const n of [u.profile?.display_name, u.real_name, u.name])
										if (n) byName.set(n.toLowerCase(), u.id);
							cursor = page.response_metadata?.next_cursor || undefined;
						} while (cursor);
						members = { at: Date.now(), byName };
					}
					return members.byName.get(name.trim().replace(/^@/, "").toLowerCase());
				}).pipe(Effect.orElseSucceed(() => undefined));

			// Slack shows mentions as <@U123>; the model reads names better.
			const humanize = (text: string) =>
				Effect.forEach([...new Set([...text.matchAll(/<@([A-Z0-9]+)>/g)].map((m) => m[1] as string))], (id) =>
					Effect.map(userName(id), (name) => [id, name] as const),
				).pipe(Effect.map((pairs) => pairs.reduce((t, [id, name]) => t.replaceAll(`<@${id}>`, `@${name}`), text)));

			type RawMessage = {
				user?: string;
				bot_id?: string;
				username?: string;
				text?: string;
				ts?: string;
			};
			const toLines = (messages: ReadonlyArray<RawMessage>) =>
				Effect.forEach(messages, (m) =>
					Effect.gen(function* () {
						const author = m.user ? yield* userName(m.user) : (m.username ?? "bot");
						return {
							author,
							text: yield* humanize(m.text ?? ""),
							ts: m.ts ?? "",
						};
					}),
				);

			/** Who a message is from: an intern, or HR. */
			const as = (persona?: Persona) =>
				persona
					? { username: badge(persona), icon_url: portrait(persona) }
					: { username: "Intern HR", icon_emoji: ":card_index_dividers:" };

			// OpenUI cards: the program and $state of each card live in SQLite, and every click re-runs the program with no
			// model call. Cards have no Query()/Mutation() tools, so a click can only change what the card shows.
			const cardId = (ref: MessageRef) => `${ref.conversationId}:${ref.messageId}`;
			const store: MessageStore = {
				get: (ref) =>
					Effect.runPromise(
						sql<{ source: string; state: string }>`SELECT source, state FROM cards WHERE id = ${cardId(ref)}`.pipe(
							Effect.map(([row]) => row && { source: row.source, state: JSON.parse(row.state) }),
						),
					),
				save: (ref, { source, state }) =>
					Effect.runPromise(
						sql`INSERT INTO cards (id, source, state) VALUES (${cardId(ref)}, ${source}, ${JSON.stringify(state)})
							ON CONFLICT (id) DO UPDATE SET state = excluded.state`.pipe(Effect.asVoid),
					),
			};
			const ui = createSlackUI({ store });
			const parser = createParser(library.toJSONSchema(), library.root ?? "Root");

			return Slack.of({
				botUserId,
				post: (channel, threadTs, text, persona) =>
					call("chat.postMessage", () =>
						web.chat.postMessage({
							channel,
							thread_ts: threadTs,
							text,
							unfurl_links: false,
							...as(persona),
						}),
					).pipe(Effect.map((r) => r.ts ?? "")),
				findUser,
				send: (channel, threadTs, text, persona) =>
					call("chat.postMessage", () =>
						web.chat.postMessage({
							channel,
							...(threadTs ? { thread_ts: threadTs } : {}),
							text,
							unfurl_links: false,
							...as(persona),
						}),
					).pipe(Effect.map((r) => ({ channel: r.channel ?? channel, ts: r.ts ?? "" }))),
				postBlocks: (channel, threadTs, text, blocks, persona) =>
					call("chat.postMessage", () =>
						web.chat.postMessage({
							channel,
							thread_ts: threadTs,
							text,
							blocks: [...blocks],
							unfurl_links: false,
							...as(persona),
						}),
					).pipe(Effect.map((r) => r.ts ?? "")),
				update: (channel, ts, text, blocks = []) =>
					call("chat.update", () => web.chat.update({ channel, ts, text, blocks: [...blocks] })).pipe(
						Effect.tapError((e) => Effect.logWarning(`could not update a message: ${e.message}`)),
						Effect.ignore,
					),
				remove: (channel, ts) => call("chat.delete", () => web.chat.delete({ channel, ts })).pipe(Effect.asVoid),
				react: (channel, ts, name) =>
					call("reactions.add", () => web.reactions.add({ channel, timestamp: ts, name })).pipe(
						Effect.asVoid,
						Effect.ignore,
					),
				context: (channel, threadTs, limit = 30) =>
					(threadTs
						? call("conversations.replies", () => web.conversations.replies({ channel, ts: threadTs, limit })).pipe(
								Effect.map((r) => (r.messages ?? []) as ReadonlyArray<RawMessage>),
							)
						: call("conversations.history", () => web.conversations.history({ channel, limit })).pipe(
								Effect.map((r) => [...(r.messages ?? [])].reverse() as ReadonlyArray<RawMessage>),
							)
					).pipe(
						Effect.flatMap(toLines),
						Effect.tapError((e) => Effect.logWarning(`could not read context: ${e.message}`)),
						Effect.orElseSucceed(() => []),
					),
				confirm: (event) =>
					(event.thread_ts && event.thread_ts !== event.ts
						? call("conversations.replies", () =>
								web.conversations.replies({
									channel: event.channel,
									ts: event.thread_ts as string,
									oldest: event.ts,
									latest: event.ts,
									inclusive: true,
									limit: 2,
								}),
							)
						: call("conversations.history", () =>
								web.conversations.history({
									channel: event.channel,
									oldest: event.ts,
									latest: event.ts,
									inclusive: true,
									limit: 1,
								}),
							)
					).pipe(
						Effect.map((r) =>
							(r.messages ?? []).some(
								(m) => m.ts === event.ts && m.user === event.user && (m.text ?? "") === (event.text ?? ""),
							),
						),
						Effect.tapError((e) => Effect.logWarning(`could not confirm event: ${e.message}`)),
						Effect.orElseSucceed(() => false),
					),
				userName,
				upload: (channel, threadTs, filename, data, comment, persona) =>
					!/\.(png|jpe?g|gif|webp)$/i.test(filename)
						? call("files.uploadV2", () =>
								web.filesUploadV2({
									channel_id: channel,
									thread_ts: threadTs,
									file: Buffer.from(data),
									filename,
									// Not the badge: Slack links its "#4821" to a channel.
									initial_comment: `${persona.name}: ${comment}`,
								}),
							).pipe(Effect.asVoid)
						: call("files.uploadV2", () => web.filesUploadV2({ file: Buffer.from(data), filename })).pipe(
								Effect.map((r) => (r.files as Array<{ files?: Array<{ id?: string }> }>)[0]?.files?.[0]?.id ?? ""),
								Effect.flatMap((id) =>
									call("chat.postMessage", () =>
										web.chat.postMessage({
											channel,
											thread_ts: threadTs,
											text: comment,
											blocks: [
												{ type: "section", text: { type: "mrkdwn", text: comment } },
												{ type: "image", slack_file: { id }, alt_text: comment.slice(0, 1900) || filename },
											],
											...as(persona),
										}),
									).pipe(
										// The image block can refer to the file before Slack has finished processing it.
										Effect.retry({ times: 5, schedule: Schedule.spaced("1500 millis") }),
									),
								),
								Effect.asVoid,
							),
				permalink: (channel, ts) =>
					call("chat.getPermalink", () => web.chat.getPermalink({ channel, message_ts: ts })).pipe(
						Effect.map((r) => r.permalink),
						Effect.orElseSucceed(() => undefined),
					),
				card: (channel, threadTs, fenced, persona, replace) =>
					Effect.gen(function* () {
						const program = fenced.trim().replace(/^```[\w-]*\n([\s\S]*?)\n```$/, "$1");
						const parsed = parser.parse(program);
						const errors = parsed.meta.errors.filter((e) => e.severity !== "warning");
						if (errors.length > 0 || !parsed.root)
							return yield* new SlackError({
								method: "card",
								message: errors.map((e) => `${e.statementId ?? e.code}: ${e.message}`).join("\n") || "no root",
							});
						// The card posts in the intern's name, like everything else they say.
						const client = {
							chat: {
								// streamCard posts a placeholder, then renders into it; a message to replace is that placeholder.
								postMessage: (args: object) =>
									replace
										? Promise.resolve({ ts: replace })
										: web.chat.postMessage({ ...args, unfurl_links: false, ...as(persona) } as never),
								update: (args: object) => web.chat.update(args as never),
								delete: (args: object) => web.chat.delete(args as never),
							},
						};
						const card = yield* call("card", () =>
							ui.streamCard(
								client,
								{ channel, thread_ts: threadTs },
								(async function* () {
									yield program;
								})(),
							),
						);
						return card.ts;
					}),
				interact: (payload) =>
					call("interact", () =>
						(payload as { type?: string }).type === "view_submission"
							? ui.handleViewSubmission(web, payload)
							: ui.handleAction(web, payload),
					).pipe(
						Effect.tapError((e) => Effect.logWarning(`a card interaction failed: ${e.message}`)),
						Effect.ignore,
					),
			});
		}),
	);
}
