import { mkdirSync } from "node:fs";
import { Config, Context, Effect, Layer, type Option, type Redacted } from "effect";

/** Everything the front desk reads from its environment. */
export class AppConfig extends Context.Service<
	AppConfig,
	{
		readonly port: number;
		/** Where people reach the front desk, for links in Slack. */
		readonly publicUrl: string;
		readonly dataDir: string;
		readonly spritesToken: Redacted.Redacted;
		readonly slackToken: Redacted.Redacted;
		readonly slackAppId: string;
		/** The Slack workspace's web address, for links to threads on the Wall. */
		readonly slackUrl: string;
		/** OpenAI-compatible base of Fireworks, ending in /inference/v1. */
		readonly llmBase: string;
		readonly llmKey: Redacted.Redacted;
		/** Always "auto": Nexus picks the model. */
		readonly llmModel: string;
		readonly maxInterns: number;
		/** Intern numbers start here, so the first hire is not "Intern #1". */
		readonly internNumberOffset: number;
		/** Amp webhook that interns' bug reports go to; reports are refused without it. */
		readonly feedbackUrl: Option.Option<Redacted.Redacted>;
	}
>()("AppConfig") {}

export const AppConfigLive = Layer.effect(
	AppConfig,
	Effect.gen(function* () {
		const dataDir = yield* Config.String("DATA_DIR").pipe(
			Config.withDefault(`${process.env.HOME}/.local/share/intern`),
		);
		mkdirSync(dataDir, { recursive: true });
		return {
			port: yield* Config.Port("PORT").pipe(Config.withDefault(8080)),
			publicUrl: yield* Config.String("PUBLIC_URL").pipe(Config.withDefault("https://intern-front-desk.fly.dev")),
			dataDir,
			spritesToken: yield* Config.Redacted("SPRITES_TOKEN"),
			slackToken: yield* Config.Redacted("SLACK_BOT_TOKEN"),
			slackAppId: yield* Config.String("SLACK_APP_ID").pipe(Config.withDefault("A0CMKDGNZ43")),
			slackUrl: yield* Config.String("SLACK_URL").pipe(Config.withDefault("https://hackclub.slack.com")),
			llmBase: yield* Config.String("LLM_BASE").pipe(Config.withDefault("https://api.fireworks.ai/inference/v1")),
			llmKey: yield* Config.Redacted("NEXUS_API_KEY"),
			llmModel: yield* Config.String("LLM_MODEL").pipe(Config.withDefault("auto")),
			// Matches the Sprites Free plan's 3 Sprites, so working interns alone never fill every desk.
			maxInterns: yield* Config.Int("MAX_INTERNS").pipe(Config.withDefault(3)),
			internNumberOffset: yield* Config.Int("INTERN_NUMBER_OFFSET").pipe(Config.withDefault(4816)),
			feedbackUrl: yield* Config.option(Config.Redacted("INTERN_FEEDBACK_URL")),
		};
	}),
);
