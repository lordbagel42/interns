import { Effect, Option, Redacted } from "effect";
import { askClaude } from "./claude.ts";
import { AppConfig } from "./config.ts";
import { type MessageEvent, Slack, withFiles } from "./slack.ts";

/** Image types Claude reads, and the most HR describes in one message. */
const SEEN = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGES = 4;
const MAX_BYTES = 5_000_000;

const LOOK_PROMPT = `Someone posted this image in Slack for an AI intern who cannot see images. Describe it so the intern can act on it: what it shows (a screenshot of a website, an app, a terminal, a diagram or a photo), all text in it word for word when it is short or the important parts when it is long, and any problem that it shows, such as overlapping elements, an error message or a broken layout, with where it is. Be precise and plain. Do not guess what the person wants.`;

/**
 * HR's eyes: a message's text with its files listed, and what each image in it shows, in words from Claude. Interns'
 * own model reads only text, so without this a screenshot in a request reaches them as nothing.
 */
export const makeEyes = Effect.gen(function* () {
	const slack = yield* Slack;
	const { claudeToken } = yield* AppConfig;

	const look = (token: string, channel: string, file: NonNullable<MessageEvent["files"]>[number]) =>
		Effect.gen(function* () {
			if (!file.url_private || !SEEN.includes(file.mimetype ?? "")) return undefined;
			const bytes = yield* slack.download(file.url_private, channel);
			if (bytes.byteLength > MAX_BYTES) return undefined;
			const answer = yield* Effect.promise(() =>
				askClaude(token, {
					model: "claude-sonnet-5-5",
					system: LOOK_PROMPT,
					content: [
						{
							type: "image",
							source: { type: "base64", media_type: file.mimetype, data: Buffer.from(bytes).toString("base64") },
						},
						{ type: "text", text: "Describe this image." },
					],
					maxTokens: 1200,
					timeoutMs: 60_000,
				}),
			);
			return answer.ok && answer.text ? `[What ${file.name ?? "the image"} shows: ${answer.text.trim()}]` : undefined;
		}).pipe(
			Effect.catchCause((cause) =>
				Effect.logWarning(`could not look at ${file.name}`, cause).pipe(Effect.as(undefined)),
			),
		);

	/** The message as text for HR and the intern: its words, its files, and what its images show. */
	const read = (event: MessageEvent) =>
		Effect.gen(function* () {
			const text = withFiles(event.text, event.files);
			if (Option.isNone(claudeToken) || !event.files?.length) return text;
			const token = Redacted.value(claudeToken.value);
			const seen = yield* Effect.forEach(event.files.slice(0, MAX_IMAGES), (f) => look(token, event.channel, f), {
				concurrency: "unbounded",
			});
			return [text, ...seen.filter((s) => s !== undefined)].join("\n");
		});

	return { read };
});
