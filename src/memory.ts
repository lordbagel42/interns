import { Honcho } from "@honcho-ai/sdk";
import { Context, Effect, Layer, Option, Redacted } from "effect";
import { AppConfig } from "./config.ts";

/** Who said something in an intern's thread: a person in Slack, or the intern. */
export type Speaker =
	| { readonly slackUser: string; readonly handle: string; readonly name: string }
	| { readonly intern: number; readonly name: string };

/** A Honcho peer ID from a Slack username or an intern's name: "raygen", "miles", "ines-garcia". Honcho IDs take letters, digits, - and _ only. */
const peerId = (name: string) =>
	name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 100);

/**
 * What HR remembers across internships, in Honcho: the requests people make, their replies to interns, and what the
 * interns said back, one Honcho session per Slack thread. Without HONCHO_API_KEY it remembers nothing. Failures are
 * logged and swallowed, since memory is never worth failing a shift over.
 */
export class Memory extends Context.Service<
	Memory,
	{
		/** Records one message in the thread's session. Returns at once; the write happens in the background. */
		remember(channel: string, threadTs: string, from: Speaker, text: string): Effect.Effect<void>;
		/** Answers a question from everything remembered, or undefined when nothing relevant is known. */
		recall(question: string): Effect.Effect<string | undefined>;
		/**
		 * What Honcho's context generator holds for one person: the peer card and the representation, or undefined when
		 * Honcho knows nothing about them yet.
		 */
		context(handle: string): Effect.Effect<string | undefined>;
	}
>()("interns/Memory") {
	static readonly layer = Layer.effect(
		Memory,
		Effect.gen(function* () {
			const { honcho } = yield* AppConfig;
			if (Option.isNone(honcho))
				return Memory.of({
					remember: () => Effect.void,
					recall: () => Effect.succeed(undefined),
					context: () => Effect.succeed(undefined),
				});
			const client = new Honcho({
				workspaceId: honcho.value.workspace,
				apiKey: Redacted.value(honcho.value.key),
			});
			const peerOf = (from: Speaker) =>
				"intern" in from
					? // Interns are throwaway; only the people they work for are worth getting to know.
						client.peer(peerId(from.name) || `intern-${from.intern}`, {
							metadata: { intern: from.intern },
							configuration: { observeMe: false },
						})
					: client.peer(peerId(from.handle) || `slack-${from.slackUser}`, {
							metadata: { slackUser: from.slackUser, name: from.name },
						});
			return Memory.of({
				remember: (channel, threadTs, from, text) =>
					Effect.tryPromise(async () => {
						const [peer, session] = await Promise.all([
							peerOf(from),
							client.session(`thread-${channel}-${threadTs.replace(".", "-")}`),
						]);
						await session.addPeers([peer]);
						await session.addMessages([peer.message(text)]);
					}).pipe(
						Effect.catchCause((cause) => Effect.logWarning("remembering a message failed", cause)),
						Effect.forkDetach(),
						Effect.asVoid,
					),
				recall: (question) =>
					Effect.tryPromise(() => client.chat(question, { reasoningLevel: "low" })).pipe(
						Effect.timeout("25 seconds"),
						Effect.map((answer) => answer?.trim() || undefined),
						Effect.catchCause((cause) => Effect.logWarning("recalling failed", cause).pipe(Effect.as(undefined))),
					),
				context: (handle) =>
					Effect.tryPromise(async () => {
						// The context generator, not a question: it returns the peer card and the representation in one call.
						const peer = await client.peer(peerId(handle));
						const context = await peer.context({
							searchQuery: "preferences, communication style, and requests to interns",
							searchTopK: 20,
						});
						const card = context.peerCard?.length
							? `Peer card:\n${context.peerCard.map((line) => `- ${line}`).join("\n")}`
							: "";
						const representation = context.representation ? `Representation:\n${context.representation}` : "";
						return [card, representation].filter(Boolean).join("\n\n") || undefined;
					}).pipe(
						Effect.timeout("20 seconds"),
						Effect.catchCause((cause) =>
							Effect.logWarning(`reading the context of ${handle} failed`, cause).pipe(Effect.as(undefined)),
						),
					),
			});
		}),
	);
}
