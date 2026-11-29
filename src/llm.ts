import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { createModels, createProvider, type Models } from "@earendil-works/pi-ai/models";
import { Context, Effect, Layer, Redacted, Schema } from "effect";
import { AppConfig } from "./config.ts";

export const PROVIDER = "nexus";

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
		): Effect.Effect<S["Type"], LlmError, S["DecodingServices"]>;
	}
>()("interns/Llm") {
	static readonly layer = Layer.effect(
		Llm,
		Effect.gen(function* () {
			const { llmBase, llmModel, llmKey } = yield* AppConfig;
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
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 200_000,
							maxTokens: 16_384,
							type: "chat",
						},
					],
					api: openAICompletionsApi(),
				}),
			);

			const json = <S extends Schema.Top>(schema: S, system: string, user: string) =>
				Effect.tryPromise({
					try: async (signal) => {
						const res = await fetch(`${llmBase}/chat/completions`, {
							method: "POST",
							headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
							signal,
							body: JSON.stringify({
								model: llmModel,
								max_tokens: 800,
								response_format: { type: "json_object" },
								messages: [
									{ role: "system", content: system },
									{ role: "user", content: user },
								],
							}),
						});
						if (!res.ok) throw new Error(`HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
						const body = (await res.json()) as {
							choices?: { message?: { content?: string } }[];
						};
						const text = body.choices?.[0]?.message?.content ?? "";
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
					Effect.timeout("30 seconds"),
					Effect.catchTag("TimeoutError", () => Effect.fail(new LlmError({ message: "timed out" }))),
				);

			return Llm.of({ models, modelId: llmModel, json });
		}),
	);
}
