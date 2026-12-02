import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { AppConfig } from "./config.ts";
import { traced } from "./telemetry.ts";

export const PROVIDER = "nexus";
/** Claude, through a Claude Code token, for senior engineers; registered only when CLAUDE_CODE_OAUTH_TOKEN is set. */
export const CLAUDE_PROVIDER = "claude";

export class LlmError extends Schema.TaggedError<LlmError>()("LlmError", {
	message: Schema.String,
}) {}

/**
 * Model access for the front desk. Every request goes to Fireworks Nexus, which picks the model for "auto".
 */
export class Llm extends Context.Service<
	Llm,
	{
		/** pi-ai models for Pi Durable, with one provider and one model: nexus/auto. */
		readonly models: Models;
		readonly modelId: string;
		/** One JSON-object completion, for small decisions like "is this a request for an intern?". */
		json<S extends Schema.Top>(
			schema: S,
			system: string,
			user: string,
			/** For longer answers than a small decision: more tokens and more time. */
			long?: boolean,
		): Effect.Effect<S["Type"], LlmError, S["DecodingServices"]>;
	}
>()("interns/Llm") {
	static readonly layer = Layer.effect(
		Llm,
		Effect.gen(function* () {
			const { llmBase, llmModel, llmKey, claudeToken } = yield* AppConfig;
			const apiKey = Redacted.value(llmKey);
			const models = createModels();
			models.setProvider(
				createProvider({
					id: PROVIDER,
					name: "Fireworks Nexus",
					baseUrl: llmBase,
					auth: {
						apiKey: {
							name: "NEXUS_API_KEY",
							resolve: async () => ({
								auth: { apiKey },
								source: "env",
							}),
						},
					},
					models: [
						{
							id: llmModel,
							name: "Nexus auto",
							api: "openai-completions",
							provider: PROVIDER,
							baseUrl: llmBase,
							reasoning: false,
							// Nexus routes image requests to a vision model (deepseek-v4p1-flash ultrafast): about 2 s a look.
							input: ["text", "image"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200_000,
							maxTokens: 16_384,
							type: "chat",
						},
					],
					api: openAICompletionsApi(),
				}),
			);
			if (Option.isSome(claudeToken)) {
				const token = Redacted.value(claudeToken.value);
				models.setProvider(
					createProvider({
						id: CLAUDE_PROVIDER,
						name: "Claude",
						baseUrl: "https://api.anthropic.com",
						auth: {
							apiKey: {
								name: "CLAUDE_CODE_OAUTH_TOKEN",
								resolve: async () => ({ auth: { apiKey: token }, source: "env" }),
							},
						},
						models: (["claude-sonnet-5-5", "claude-opus-5-5"] as const).map((id) => ({
							id,
							name: id,
							api: "anthropic-messages",
							provider: CLAUDE_PROVIDER,
							baseUrl: "https://api.anthropic.com",
							reasoning: false,
							input: ["text", "image"] as Array<"text" | "image">,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200_000,
							maxTokens: 32_000,
							type: "chat" as const,
						})),
						api: anthropicMessagesApi(),
					}),
				);
			}

			const json = <S extends Schema.Top>(schema: S, system: string, user: string, long = false) =>
				traced(
					"llm.chat",
					{ "llm.provider": PROVIDER, "llm.model": llmModel, "llm.request.long": long },
					Effect.tryPromise({
						try: async (signal) => {
							const res = await fetch(`${llmBase}/chat/completions`, {
								method: "POST",
								headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
								signal,
								body: JSON.stringify({
									model: llmModel,
									// Nexus routes to reasoning models, whose thinking counts against this limit too: a persona's
									// thinking alone took up to 725 tokens, so 800 sometimes ended before the answer began.
									max_tokens: long ? 16_384 : 4096,
									response_format: { type: "json_object" },
									// Prompts carry text clipped by UTF-16 length, which can split an emoji into a lone surrogate;
									// Nexus answers a request with one 400 "Invalid request", so replace them.
									messages: [
										{ role: "system", content: system.toWellFormed() },
										{ role: "user", content: user.toWellFormed() },
									],
								}),
							});
							if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
							const body = (await res.json()) as {
								choices?: { message?: { content?: string }; finish_reason?: string }[];
							};
							const text = body.choices?.[0]?.message?.content ?? "";
							if (body.choices?.[0]?.finish_reason === "length")
								throw new Error(`the answer hit max_tokens after ${text.length} characters`);
							// Some models wrap JSON in a code fence despite response_format.
							return JSON.parse(text.replace(/^```(?:json)?\s*|\s*```$/g, "")) as unknown;
						},
						catch: (e) => new LlmError({ message: String(e) }),
					}).pipe(
						Effect.flatMap((value) =>
							Schema.decodeUnknownEffect(schema)(value).pipe(
								Effect.mapError(
									(e) =>
										new LlmError({
											message: `bad JSON from model: ${e.message}`,
										}),
								),
							),
						),
						Effect.timeout(long ? "2 minutes" : "30 seconds"),
						Effect.catchTag("TimeoutError", () => Effect.fail(new LlmError({ message: "timed out" }))),
					),
				);

			return Llm.of({ models, modelId: llmModel, json });
		}),
	);
}
