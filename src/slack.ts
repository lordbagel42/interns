import { randomUUID } from "node:crypto";
import type { MessageRef, MessageStore } from "@openuidev/channels";
import { createSlackUI, library } from "@openuidev/channels/slack";
import { createParser } from "@openuidev/lang-core";
import type { KnownBlock } from "@slack/web-api";
import { Context, Effect, Layer, Option, Redacted, Schedule, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { AppConfig } from "./config.ts";
import { askDm, dmUser, GuardedWebClient, mayDm, offLimits, openDmAsk } from "./off-limits.ts";
import { badge, type Persona, portrait } from "./persona.ts";
import { count, traced } from "./telemetry.ts";

export class SlackError extends Schema.TaggedError<SlackError>()("SlackError", {
	method: Schema.String,
	message: Schema.String,
}) {}

/** A Slack message event, as much of it as the front desk uses. */
const SlackFile = Schema.Struct({
	name: Schema.optional(Schema.String),
	mimetype: Schema.optional(Schema.String),
	url_private: Schema.optional(Schema.String),
});

/**
 * A message's text with a line for each file posted with it (screenshots, PDFs), so whoever reads the text knows the
 * files are there and how to get them. Everything that reads a message as text goes through this.
 */
export const withFiles = (text: string | undefined, files: ReadonlyArray<typeof SlackFile.Type> | undefined) =>
	[
		text ?? "",
		...(files ?? []).map(
			(f) =>
				`[Attached ${f.mimetype?.startsWith("image/") ? "image" : "file"}: ${f.name ?? "file"} (${f.mimetype ?? "unknown type"}). Download it with slack_file: ${f.url_private ?? "(no URL)"}${f.mimetype?.startsWith("image/") ? ", then read the file to look at it" : ""}.]`,
		),
	]
		.join("\n")
		.trim();

export const MessageEvent = Schema.Struct({
	type: Schema.Literals(["message", "app_mention"]),
	subtype: Schema.optional(Schema.String),
	user: Schema.optional(Schema.String),
	bot_id: Schema.optional(Schema.String),
	text: Schema.optional(Schema.String),
	files: Schema.optional(Schema.Array(SlackFile)),
	ts: Schema.String,
	thread_ts: Schema.optional(Schema.String),
	channel: Schema.String,
	channel_type: Schema.optional(Schema.String),
	/** Short-lived token Slack adds when someone mentions or DMs the app; a bot token needs it to search Slack. */
	action_token: Schema.optional(Schema.String),
	/** Where some Slack docs put the same token instead. */
	assistant_thread: Schema.optional(Schema.Struct({ action_token: Schema.optional(Schema.String) })),
});
/**
 * `slackText` is the text as Slack sent it, kept when HR adds the files and what the images show to `text`. Slack's
 * events never carry it (decoding drops unknown keys), so it always comes from HR.
 */
export type MessageEvent = typeof MessageEvent.Type & { readonly slackText?: string };

/** What a Slack method name looks like; anything else (a URL, a path) never reaches the client. */
const METHOD = /^[a-z]+(\.[a-zA-Z]+)+$/;
/**
 * Methods an intern may not call: ones that revoke or reconfigure Intern HR, need an admin, read HR's own disk
 * (files.upload* takes a local path), or undo other people's work and access (files, channel membership).
 */
const OFF_LIMITS =
	/^(auth\.revoke|apps\.|admin\.|oauth\.|openid\.|tooling\.|files\.upload|files\.delete|conversations\.(invite|kick|archive|rename|leave|close))/;
/** Methods that change a message, which an intern may use on their own messages only. */
const EDITS = new Set(["chat.update", "chat.delete"]);
/**
 * Methods that change a ping group (a Slack user group): its name, its handle, or who is in it. Only HR's keeper may
 * call them. Reading the list of groups and their members is open to any intern.
 */
const changesPingGroup = (method: string) =>
	method.startsWith("usergroups.") && method !== "usergroups.list" && method !== "usergroups.users.list";
/** Argument names that point at a conversation, which must be public or the intern's own. */
const CHANNEL_ARGS = ["channel", "channel_id"] as const;
/** Largest file an intern may download, so one file can't fill HR's memory. */
const MAX_DOWNLOAD = 50 * 1024 * 1024;
/** Argument names that point at a file or canvas, which must be public, in the intern's conversation, or HR's own. */
const FILE_ARGS = ["file", "canvas_id"] as const;
/** Methods that post a message, which always go out under the intern's name and portrait. */
const POSTS = new Set(["chat.postMessage", "chat.postEphemeral", "chat.scheduleMessage"]);
/** Methods that list conversations, which list only public channels for an intern. */
const LISTS = new Set(["conversations.list", "users.conversations"]);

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
/** A message that starts with "##" is an aside between people: HR and interns ignore it (RFC i, rule 1). */
export const isAside = (text: string | undefined) => (text ?? "").trimStart().startsWith("##");

/**
 * RFC i, Hack Club's guidelines for AI agents in Slack: from a message's raw text, whether HR and interns must leave it
 * alone. A "##" aside always; a "<>" message (Slack sends it as "&lt;&gt;") or one that pings a user group, @here,
 * @channel or @everyone, unless it also mentions Intern HR directly.
 */
export const ignoredByRfc = (raw: string | undefined, botUserId: string) => {
	const text = (raw ?? "").trimStart();
	if (isAside(text)) return true;
	if (text.includes(`<@${botUserId}>`)) return false;
	return /^(<>|&lt;&gt;)/.test(text) || /<!(subteam\^|here|channel|everyone)/.test(text);
};

/**
 * Whether a message that doesn't mention HR still calls on it: "intern" asks for an intern, and "HR" (capitals, as a
 * word) talks to HR itself. One that opens by mentioning someone else ("@Amp make the interns …") is for them.
 */
export const callsHR = (text: string, raw: string, botUserId: string) => {
	const first = /^\s*<@([A-Z0-9]+)(?:\|[^>]*)?>/.exec(raw)?.[1];
	if (first !== undefined && first !== botUserId && !raw.includes(`<@${botUserId}>`)) return false;
	return /\binterns?\b/i.test(text) || /\bHR\b/.test(text);
};

/** "@Intern HR !stop": ends the current turn in that thread, not the conversation (RFC i, rule 2). */
export const isStop = (raw: string | undefined, botUserId: string) =>
	new RegExp(`^\\s*<@${botUserId}>\\s*!stop\\b`, "i").test(raw ?? "");

export class Slack extends Context.Service<
	Slack,
	{
		readonly botUserId: string;
		/** The workspace's web address without a trailing slash: SLACK_URL, or what Slack says it is. */
		readonly workspaceUrl: string;
		/** Where the interns work: ORG_NAME, or the Slack workspace's name. */
		readonly orgName: string;
		/** Whether HR keeps out of this channel entirely: its name says "announce", "bulletin" or "construct". */
		offLimits(channel: string): Effect.Effect<boolean>;
		/**
		 * Makes sure HR is a member of a public channel it got a message from. Slack sends the mention that invites HR to a
		 * channel, and that mention can arrive before the membership settles, so HR joins before it reads or posts.
		 */
		join(channel: string): Effect.Effect<void>;
		/**
		 * Whether HR handles this message. A public channel HR is not in sends only messages the app's installer can read
		 * (their `user_events` in slack/manifest.json): HR takes an AUTO_JOIN_USERS "intern" message there, or a mention inviting HR,
		 * and drops the rest without a trace. Everything in a channel HR is in, a DM or a private channel counts.
		 */
		hears(event: MessageEvent): Effect.Effect<boolean>;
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
		/** A member's Slack username, their unique handle ("raygen"); the ID when Slack can't say. */
		userHandle(id: string): Effect.Effect<string>;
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
		/**
		 * Calls a Slack Web API method as the Intern HR bot, for the intern working in thread `homeThread` of `home`. Posts
		 * always go out as `persona`, and chat.update and chat.delete work on the intern's own messages only. Refuses,
		 * without calling it, a method in OFF_LIMITS or one aimed at a private channel, DM or group DM other than `home`:
		 * anyone in a thread can steer an intern, so the bot's other private conversations stay out of reach. Joins a
		 * public channel the bot isn't in yet when Slack asks for that.
		 */
		api(
			method: string,
			args: Record<string, unknown>,
			persona: Persona,
			home: string,
			homeThread: string,
			/**
			 * The person who hired the intern. Only the keeper, who runs this front desk, may change a ping group with
			 * this intern: anyone else's request is refused before Slack sees it.
			 */
			hirer: string,
		): Effect.Effect<unknown, SlackError>;
		/**
		 * Searches public channels with assistant.search.context. Uses the user token when there is one; otherwise the
		 * bot token, which Slack only accepts with a fresh `actionToken` from a mention or DM.
		 */
		search(args: Record<string, unknown>, actionToken: string | undefined): Effect.Effect<unknown, SlackError>;
		/**
		 * Downloads a file Slack hosts (a url_private, such as a canvas) with the bot token, for the intern working in
		 * `home`. Only files that are public, in `home`, or the bot's own.
		 */
		download(url: string, home: string): Effect.Effect<Uint8Array, SlackError>;
	}
>()("interns/Slack") {
	static readonly layer = Layer.effect(
		Slack,
		Effect.gen(function* () {
			const { slackToken, slackUserToken, slackUrl, orgName, access, maintainer } = yield* AppConfig;
			const sql = yield* SqlClient.SqlClient;
			const clientOptions = {
				// The default retries for half an hour; a stuck call should fail fast and show up in the logs.
				retryConfig: { retries: 2, maxRetryTime: 10_000 },
				timeout: 15_000,
				// Interns name methods; an absolute URL there would send the token to that URL.
				allowAbsoluteUrls: false,
			};
			const web = new GuardedWebClient(Redacted.value(slackToken), clientOptions);
			const userWeb = Option.map(slackUserToken, (token) => new GuardedWebClient(Redacted.value(token), clientOptions));
			const call = <A>(method: string, f: () => Promise<A>) =>
				traced(
					`slack.${method}`,
					{ "slack.method": method },
					Effect.tryPromise({
						try: f,
						// Slack's error code alone ("missing_scope") hides what it needed; its response says.
						catch: (e) => {
							const data =
								typeof e === "object" && e !== null && "data" in e ? (e.data as { error?: unknown }) : undefined;
							const message = data?.error ? JSON.stringify(data) : e instanceof Error ? e.message : String(e);
							return new SlackError({ method, message });
						},
					}),
				).pipe(
					Effect.tap(() => Effect.sync(() => count("slack", { method, ok: true }))),
					Effect.tapError(() => Effect.sync(() => count("slack", { method, ok: false }))),
				);

			const auth = yield* call("auth.test", () => web.auth.test()).pipe(Effect.orDie);
			const botUserId = auth.user_id ?? "";
			const workspaceUrl = Option.getOrElse(slackUrl, () => auth.url ?? "https://slack.com").replace(/\/+$/, "");
			const org = Option.getOrElse(orgName, () => auth.team ?? "the company");
			yield* Effect.logInfo(`Slack connected as ${auth.user} (${botUserId}) in ${auth.team}`);

			/** Everyone HR has looked up, by lowercased names. users.list can't list an org-wide install's members. */
			const seen = new Map<string, string>();
			const learn = (id: string, u?: { name?: string; real_name?: string; profile?: { display_name?: string } }) => {
				for (const n of [u?.profile?.display_name, u?.real_name, u?.name]) if (n) seen.set(n.toLowerCase(), id);
			};
			const names = new Map<string, string>();
			const userName = (id: string) =>
				names.has(id)
					? Effect.succeed(names.get(id) as string)
					: call("users.info", () => web.users.info({ user: id })).pipe(
							Effect.tap((r) => Effect.sync(() => learn(id, r.user))),
							Effect.map((r) => r.user?.profile?.display_name || r.user?.real_name || r.user?.name || id),
							Effect.tap((name) => Effect.sync(() => names.set(id, name))),
							Effect.orElseSucceed(() => id),
						);

			/**
			 * The person who runs this front desk, by the name HR calls them: only they may change a ping group, a Slack
			 * user group. Every intern of theirs may change one; everyone else's intern is refused.
			 */
			const keeper = maintainer ? yield* userName(maintainer) : "whoever runs Intern HR";
			const handles = new Map<string, string>();
			const userHandle = (id: string) =>
				handles.has(id)
					? Effect.succeed(handles.get(id) as string)
					: call("users.info", () => web.users.info({ user: id })).pipe(
							Effect.tap((r) => Effect.sync(() => learn(id, r.user))),
							Effect.map((r) => r.user?.name || id),
							Effect.tap((handle) => Effect.sync(() => handles.set(id, handle))),
							Effect.orElseSucceed(() => id),
						);

			/** Every member by lowercased names, refreshed at most every 10 minutes. */
			let members: { at: number; byName: Map<string, string> } = { at: 0, byName: new Map() };
			const findUser = (name: string) =>
				Effect.gen(function* () {
					const key = name.trim().replace(/^@/, "").toLowerCase();
					if (seen.has(key)) return seen.get(key);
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
					return members.byName.get(key);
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
				files?: ReadonlyArray<typeof SlackFile.Type>;
				ts?: string;
			};
			const toLines = (messages: ReadonlyArray<RawMessage>) =>
				Effect.forEach(messages, (m) =>
					Effect.gen(function* () {
						const author = m.user ? yield* userName(m.user) : (m.username ?? "bot");
						return {
							author,
							text: yield* humanize(withFiles(m.text, m.files)),
							ts: m.ts ?? "",
						};
					}),
				);

			/** Who a message is from: an intern, or HR. */
			const as = (persona?: Persona) =>
				persona
					? { username: badge(persona), icon_url: portrait(persona) }
					: { username: "Intern HR", icon_emoji: ":card_index_dividers:" };
			/** A broadcast mention: "<!channel>", "<!here>" or "<!everyone>". */
			const BROADCAST = /<!(channel|here|everyone)\b/;
			/**
			 * Who a message that may notify a whole channel is from. Slack turns a broadcast mention into plain text in a
			 * message that gives the app a custom name and icon (the intern's badge), and keeps it only in a message with the
			 * bot's own name. So an intern's broadcast mention posts as Intern HR, with the intern named in the text.
			 */
			const broadcast = (text: string) => BROADCAST.test(text) && access.broadcasts();
			const sender = (persona: Persona | undefined, text: string) =>
				persona && broadcast(text) ? as(undefined) : as(persona);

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

			/** Whether an intern working in `home` may use a conversation: their own, or a public channel. */
			const conversationAllowed = (id: string, home: string) =>
				id === home
					? Effect.succeed(true)
					: call("conversations.info", () => web.conversations.info({ channel: id })).pipe(
							Effect.map(({ channel: c }) => !!c && !c.is_private && !c.is_im && !c.is_mpim),
							Effect.orElseSucceed(() => false),
						);
			/**
			 * Whether the message at `args.ts` in `args.channel` is one the intern posted: HR's bot, with the intern's badge.
			 * Looks in `args.thread_ts`, else in the intern's thread, else among the channel's top-level messages.
			 */
			const postedBy = (persona: Persona, args: Record<string, unknown>, homeThread: string) => {
				const { channel, ts } = args;
				if (typeof channel !== "string" || typeof ts !== "string") return Effect.succeed(false);
				const thread = typeof args.thread_ts === "string" ? args.thread_ts : homeThread;
				const range = { channel, oldest: ts, latest: ts, inclusive: true, limit: 2 };
				const mine = (messages: ReadonlyArray<{ ts?: string; bot_id?: string; username?: string }> | undefined) =>
					(messages ?? []).some((m) => m.ts === ts && m.bot_id === auth.bot_id && m.username === badge(persona));
				return call("conversations.replies", () => web.conversations.replies({ ...range, ts: thread })).pipe(
					Effect.map((r) => mine(r.messages)),
					Effect.orElseSucceed(() => false),
					Effect.flatMap((found) =>
						found
							? Effect.succeed(true)
							: call("conversations.history", () => web.conversations.history(range)).pipe(
									Effect.map((r) => mine(r.messages)),
									Effect.orElseSucceed(() => false),
								),
					),
				);
			};
			/** Whether an intern working in `home` may use a file or canvas: a public one, one in `home`, or HR's own. */
			const fileAllowed = (id: string, home: string) =>
				call("files.info", () => web.files.info({ file: id, count: 1 })).pipe(
					Effect.map(
						({ file: f }) =>
							!!f &&
							(f.is_public === true ||
								f.user === botUserId ||
								[...(f.channels ?? []), ...(f.groups ?? []), ...(f.ims ?? [])].includes(home)),
					),
					Effect.orElseSucceed(() => false),
				);

			/** Channels whose membership HR already checked, so a busy channel costs one call per 10 minutes. */
			const membership = new Map<string, { at: number; member: boolean }>();
			/** A failed lookup counts as no and is not cached, so HR never acts in a channel it may not be in. */
			const member = (channel: string) =>
				Effect.gen(function* () {
					if (!/^C[A-Z0-9]{8,}$/.test(channel)) return true;
					const known = membership.get(channel);
					if (known && Date.now() - known.at < 600_000) return known.member;
					const info = yield* call("conversations.info", () => web.conversations.info({ channel })).pipe(Effect.option);
					if (Option.isNone(info)) return false;
					const is = info.value.channel?.is_member === true;
					membership.set(channel, { at: Date.now(), member: is });
					return is;
				});
			const hears = (event: MessageEvent) =>
				event.type === "app_mention" || (access.autoJoins(event.user ?? "") && /\binterns?\b/i.test(event.text ?? ""))
					? Effect.succeed(true)
					: member(event.channel);
			/**
			 * Joins a public channel HR is not in, such as the one a mention invited HR to or one the maintainer asked for an
			 * intern in. A failed join leaves the message to fail on its own, and the next message tries again.
			 */
			const join = (channel: string) =>
				Effect.gen(function* () {
					if (yield* member(channel)) return;
					yield* Effect.logInfo(`${channel}: HR is not a member yet, so it joins`);
					yield* call("conversations.join", () => web.conversations.join({ channel })).pipe(
						Effect.tap(() => Effect.sync(() => membership.set(channel, { at: Date.now(), member: true }))),
						Effect.tapError((e) => Effect.logWarning(`could not join ${channel}: ${e.message}`)),
						Effect.ignore,
					);
				});

			return Slack.of({
				botUserId,
				workspaceUrl,
				orgName: org,
				offLimits: (channel) => Effect.promise(() => offLimits(web, channel)),
				join,
				hears,
				post: (channel, threadTs, text, persona) =>
					call("chat.postMessage", () =>
						web.chat.postMessage({
							channel,
							thread_ts: threadTs,
							...(persona && broadcast(text) ? { text: `*${badge(persona)}:* ${text}` } : { text }),
							unfurl_links: false,
							...sender(persona, text),
						}),
					).pipe(Effect.map((r) => r.ts ?? "")),
				findUser,
				send: (channel, threadTs, text, persona) =>
					call("chat.postMessage", () =>
						web.chat.postMessage({
							channel,
							...(threadTs ? { thread_ts: threadTs } : {}),
							...(persona && broadcast(text) ? { text: `*${badge(persona)}:* ${text}` } : { text }),
							unfurl_links: false,
							...sender(persona, text),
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
						// "##" at the start of a message marks it as not for HR or interns; they never read it.
						Effect.map((messages) => messages.filter((m) => !isAside(m.text))),
						Effect.flatMap(toLines),
						Effect.tapError((e) => Effect.logWarning(`could not read context: ${e.message}`)),
						Effect.orElseSucceed(() => []),
					),
				confirm: (event) => {
					const read = () =>
						event.thread_ts && event.thread_ts !== event.ts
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
								);
					// HR remembers a channel it joined for 10 minutes. Someone may have removed HR since: forget it, join again, read again.
					return read().pipe(
						Effect.catchIf(
							(e) => e.message.includes("not_in_channel"),
							() =>
								Effect.sync(() => membership.delete(event.channel)).pipe(
									Effect.andThen(join(event.channel)),
									Effect.andThen(read()),
								),
						),
						Effect.map((r) =>
							(r.messages ?? []).some(
								(m) =>
									m.ts === event.ts &&
									m.user === event.user &&
									(m.text ?? "") === (event.slackText ?? event.text ?? ""),
							),
						),
						Effect.tapError((e) => Effect.logWarning(`could not confirm event: ${e.message}`)),
						Effect.orElseSucceed(() => false),
					);
				},
				userName,
				userHandle,
				// Uploaded unshared, then posted by the intern: a file's own share message can't take a persona.
				upload: (channel, threadTs, filename, data, comment, persona) =>
					call("files.uploadV2", () => web.filesUploadV2({ file: Buffer.from(data), filename })).pipe(
						Effect.map(
							(r) => (r.files as Array<{ files?: Array<{ id?: string; permalink?: string }> }>)[0]?.files?.[0],
						),
						Effect.flatMap((file) =>
							call("chat.postMessage", () =>
								web.chat.postMessage({
									channel,
									thread_ts: threadTs,
									...(/\.(png|jpe?g|gif|webp)$/i.test(filename)
										? {
												text: comment,
												blocks: [
													{ type: "section", text: { type: "mrkdwn", text: comment } },
													{
														type: "image",
														slack_file: { id: file?.id ?? "" },
														alt_text: comment.slice(0, 1900) || filename,
													},
												],
											}
										: // A link to the file attaches it to this message.
											{ text: `${comment}\n<${file?.permalink ?? ""}|${filename}>` }),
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
				api: (method, args, persona, home, homeThread, hirer) =>
					Effect.gen(function* () {
						const refuse = (message: string) => Effect.fail(new SlackError({ method, message }));
						if (!METHOD.test(method)) return yield* refuse(`"${method}" is not a Slack method name.`);
						if (OFF_LIMITS.test(method)) return yield* refuse(`${method} is off limits for interns.`);
						if (changesPingGroup(method) && hirer !== keeper)
							return yield* refuse(
								`${method} changes a ping group, and only ${keeper} can change ping groups. Ask ${keeper} to make this change.`,
							);
						/**
						 * Posts the request to add a person to the thread's direct messages: a button with a popup that the
						 * thread's creator must approve. A request already open for that person is not asked twice.
						 */
						const askForDm = (user: string) =>
							Effect.gen(function* () {
								const open = openDmAsk(home, homeThread, user);
								if (open) return open.ts;
								const nonce = randomUUID();
								const ts = yield* call("chat.postMessage", () =>
									web.chat.postMessage({
										channel: home,
										thread_ts: homeThread,
										text: `<@${hirer}>, the intern wants to send <@${user}> a direct message. Approve it to add them to this thread's whitelist.`,
										blocks: [
											{
												type: "section",
												text: {
													type: "mrkdwn",
													text: `*Direct message request*\nThe intern wants to send <@${user}> a direct message.`,
												},
											},
											{
												type: "actions",
												elements: [
													{
														type: "button",
														action_id: "allow_dm",
														text: { type: "plain_text", text: "Allow" },
														value: nonce,
														confirm: {
															title: { type: "plain_text", text: "Allow this person?" },
															text: {
																type: "mrkdwn",
																text: `<@${user}> joins this thread's whitelist for direct messages.`,
															},
															confirm: { type: "plain_text", text: "Allow" },
															deny: { type: "plain_text", text: "Do not allow" },
														},
													},
												],
											},
										],
									}),
								).pipe(
									Effect.map((r) => r.ts ?? ""),
									Effect.orElseSucceed(() => ""),
								);
								askDm(nonce, { channel: home, thread: homeThread, target: user, requester: hirer, ts });
								return ts;
							});
						for (const key of CHANNEL_ARGS) {
							const id = args[key];
							if (id === undefined) continue;
							if (typeof id === "string" && (yield* conversationAllowed(id, home))) continue;
							if (POSTS.has(method) && typeof id === "string") {
								const user = yield* Effect.promise(() => dmUser(web, id));
								if (user !== undefined) {
									if (yield* Effect.promise(() => mayDm(web, home, homeThread, id))) continue;
									yield* askForDm(user);
									return yield* refuse(
										`${user} did not send a message in your thread. HR asked <@${hirer}> to approve a direct message to them. Try again after the approval.`,
									);
								}
							}
							return yield* refuse(
								`Interns may use public channels and their own thread's conversation only. ${String(id)} is private, a DM to someone outside the thread, or unknown.`,
							);
						}
						for (const key of FILE_ARGS) {
							const id = args[key];
							if (id !== undefined && !(typeof id === "string" && (yield* fileAllowed(id, home))))
								return yield* refuse(
									`Interns may use files and canvases that are public, in their own thread's conversation, or made by Intern HR only. ${String(id)} is not.`,
								);
						}
						if (EDITS.has(method) && !(yield* postedBy(persona, args, homeThread)))
							return yield* refuse(
								`Interns may ${method === "chat.delete" ? "delete" : "edit"} their own messages only. Give its channel and ts, and thread_ts when it is in a thread other than yours.`,
							);
						const sent = LISTS.has(method)
							? { ...args, types: "public_channel" }
							: POSTS.has(method)
								? {
										...Object.fromEntries(Object.entries(args).filter(([k]) => k !== "icon_emoji")),
										// A broadcast posts as Intern HR, like the message tool's, or Slack drops the ping.
										...(typeof args.text === "string" && broadcast(args.text)
											? { text: `*${badge(persona)}:* ${args.text}` }
											: {}),
										...sender(persona, typeof args.text === "string" ? args.text : ""),
									}
								: EDITS.has(method)
									? Object.fromEntries(Object.entries(args).filter(([k]) => k !== "thread_ts"))
									: args;
						const send = call(method, () => web.apiCall(method, sent));
						// On an org-wide (Enterprise Grid) install, workspace-wide methods such as conversations.list need the
						// workspace's team_id, which the token's own team (the org) isn't; give them the home channel's workspace.
						const inWorkspace = call("conversations.info", () => web.conversations.info({ channel: home })).pipe(
							Effect.flatMap((info) => {
								const team_id = (info.channel as { context_team_id?: string } | undefined)?.context_team_id;
								return team_id
									? call(method, () => web.apiCall(method, { ...sent, team_id }))
									: Effect.fail(new SlackError({ method, message: "the thread's workspace is unknown" }));
							}),
						);
						// The bot reads a public channel only once it's a member; join it then, which anyone can do.
						return yield* send.pipe(
							Effect.catchIf(
								(e) => /"missing_argument"[^}]*"team_id"|"team_access_not_granted"/.test(e.message),
								() => inWorkspace,
							),
							Effect.catchIf(
								(e) =>
									e.message.includes('"not_in_channel"') && typeof args.channel === "string" && args.channel !== home,
								() =>
									call("conversations.join", () => web.conversations.join({ channel: args.channel as string })).pipe(
										Effect.andThen(send),
									),
							),
						);
					}),
				search: (args, actionToken) =>
					call("assistant.search.context", () =>
						Option.match(userWeb, {
							// The user token reaches whatever its owner can read; keep the intern to public channels.
							onSome: (user) => user.apiCall("assistant.search.context", { ...args, channel_types: "public_channel" }),
							onNone: () => {
								if (!actionToken)
									throw new Error(
										"Slack lets Intern HR search only right after someone mentions @Intern HR or DMs it, and nobody has in this thread yet. Ask someone in the thread to mention @Intern HR, then search again.",
									);
								return web.apiCall("assistant.search.context", { ...args, action_token: actionToken });
							},
						}),
					),
				download: (url, home) =>
					Effect.gen(function* () {
						// The bot token goes only to Slack's own file host, for a file the intern may see.
						const id = /^https:\/\/files\.slack\.com\/files-(?:pri|tmb)\/T[A-Z0-9]+-(F[A-Z0-9]+)\//.exec(url)?.[1];
						if (!id)
							return yield* new SlackError({
								method: "download",
								message: "Give a file's url_private or url_private_download (https://files.slack.com/files-pri/...).",
							});
						if (!(yield* fileAllowed(id, home)))
							return yield* new SlackError({
								method: "download",
								message: `Interns may download files that are public, in their own thread's conversation, or made by Intern HR only. ${id} is not.`,
							});
						return yield* call("download", async () => {
							const res = await fetch(url, {
								headers: { authorization: `Bearer ${Redacted.value(slackToken)}` },
								signal: AbortSignal.timeout(60_000),
							});
							if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
							if (Number(res.headers.get("content-length") ?? 0) > MAX_DOWNLOAD)
								throw new Error("The file is over 50 MB.");
							const chunks: Uint8Array[] = [];
							let size = 0;
							const reader = res.body.getReader();
							for (let next = await reader.read(); !next.done; next = await reader.read()) {
								size += next.value.byteLength;
								if (size > MAX_DOWNLOAD) {
									await reader.cancel();
									throw new Error("The file is over 50 MB.");
								}
								chunks.push(next.value);
							}
							return new Uint8Array(Buffer.concat(chunks));
						});
					}),
			});
		}),
	);
}
