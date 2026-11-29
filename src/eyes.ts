import { Effect, Redacted } from "effect";
import { AppConfig } from "./config.ts";
import { type MessageEvent, Slack, withFiles } from "./slack.ts";

/** Image types the model reads, and the most HR describes in one message. */
const SEEN = ["image/png", "image/jpeg", "image/gif", "image/webp"];
const MAX_IMAGES = 4;
const MAX_BYTES = 5_000_000;

const LOOK_PROMPT = `Someone posted this image in Slack with the message below, for an AI intern who will do what they ask. Your note is what HR and the intern read first; the intern can open the image itself later. In at most 100 words, say what the image shows as it bears on their request: what it is (which page or part of a page, which app, a terminal, a diagram or a photo), any words in it that matter, and where in the image the thing they are asking about is. They attached the image to show what they are asking about, so read it as evidence of that, even when it is a close crop with no words or page around it. When you cannot tell which part they mean, name the likely candidates (for an overlap: the shapes that cross or sit where they should not); do not say that the image fails to show their request. Be plain and precise; no advice on how to fix it.`;

/**
 * HR's eyes: a message's text with its files listed, and a short note on what each image in it shows, read with the
 * message in mind. HR triages from text, so this is how it learns what a screenshot is about. It runs before HR
 * answers, so it uses the interns' own fast model (about 2 s), not Claude (about 11 s).
 */
export const makeEyes = Effect.gen(function* () {
	const slack = yield* Slack;
	const { llmBase, llmKey, llmModel } = yield* AppConfig;

	const look = (event: MessageEvent, file: NonNullable<MessageEvent["files"]>[number]) =>
		Effect.gen(function* () {
			if (!file.url_private || !SEEN.includes(file.mimetype ?? "")) return undefined;
			const bytes = yield* slack.download(file.url_private, event.channel);
			if (bytes.byteLength > MAX_BYTES) return undefined;
			const note = yield* Effect.tryPromise(async (signal) => {
				const res = await fetch(`${llmBase}/chat/completions`, {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${Redacted.value(llmKey)}` },
					signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
					body: JSON.stringify({
						model: llmModel,
						max_tokens: 2000,
						messages: [
							{ role: "system", content: LOOK_PROMPT },
							{
								role: "user",
								content: [
									{ type: "text", text: `Their message: ${event.text ?? "(no text)"}` },
									{
										type: "image_url",
										image_url: { url: `data:${file.mimetype};base64,${Buffer.from(bytes).toString("base64")}` },
									},
								],
							},
						],
					}),
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
				const body = (await res.json()) as { choices?: { message?: { content?: string } }[] };
				return body.choices?.[0]?.message?.content?.trim();
			});
			return note ? `[What ${file.name ?? "the image"} shows: ${note}]` : undefined;
		}).pipe(
			Effect.catchCause((cause) =>
				Effect.logWarning(`could not look at ${file.name}`, cause).pipe(Effect.as(undefined)),
			),
		);

	/** The message as text for HR and the intern: its words, its files, and what its images show. */
	const read = (event: MessageEvent) =>
		Effect.gen(function* () {
			const text = withFiles(event.text, event.files);
			if (!event.files?.length) return text;
			const seen = yield* Effect.forEach(event.files.slice(0, MAX_IMAGES), (f) => look(event, f), {
				concurrency: "unbounded",
			});
			return [text, ...seen.filter((s) => s !== undefined)].join("\n");
		});

	return { read };
});
