import { mkdirSync } from "node:fs";
import { Config, Context, Effect, Layer, Option, type Redacted } from "effect";

/**
 * Who may hire or rehire an intern when HIRE_USERS is not set: raygen (U08R4KDL6UF, the MAINTAINER in hr.ts) and
 * niko (U08SF8MVC82).
 */
const HIRE_USERS_DEFAULT = "U08R4KDL6UF,U08SF8MVC82";

/** The only Slack channels HR listens in when CHANNELS is not set: #hedge-fund-pancakes. */
const CHANNELS_DEFAULT = "C09Q61K1R1B";

const idList = (ids: string) =>
	ids
		.split(",")
		.map((id) => id.trim())
		.filter((id) => id !== "");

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
		/** Default minutes of rest between a promoted employee's work sessions, by rank; an employee may pick its own. */
		readonly checkInMinutes: { readonly regular: number; readonly lead: number };
		/** Amp webhook that interns' bug reports go to; reports are refused without it. */
		readonly feedbackUrl: Option.Option<Redacted.Redacted>;
		/** Where HR reads GitHub events for interns' subscriptions; a gateway base URL works here too. */
		readonly githubApiBase: string;
		/** Read-only GitHub token for those subscriptions; watching is off without one. */
		readonly githubToken: Option.Option<Redacted.Redacted>;
		/** Extra Slack user IDs, besides raygen, allowed to file a BUGREPORT in an intern's thread. */
		readonly bugreportUsers: ReadonlyArray<string>;
		/** Extra Slack user IDs, besides raygen, allowed to hire or rehire an intern. Empty means anyone can hire. */
		readonly hireUsers: ReadonlyArray<string>;
		/** A Claude Code OAuth token from `claude setup-token`, for the senior engineer; off without it. */
		readonly claudeToken: Option.Option<Redacted.Redacted>;
		/** Slack channel IDs HR listens in; messages anywhere else, DMs included, are ignored. Empty means everywhere. */
		readonly channels: ReadonlyArray<string>;

		/** Honcho, where HR remembers people and past internships; memory is off without a key. */
		readonly honcho: Option.Option<{
			readonly key: Redacted.Redacted;
			readonly workspace: string;
		}>;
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
			publicUrl: yield* Config.String("PUBLIC_URL").pipe(Config.withDefault("https://interns.raygen.dev")),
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
			checkInMinutes: {
				regular: yield* Config.Int("REGULAR_CHECK_IN_MINUTES").pipe(Config.withDefault(30)),
				lead: yield* Config.Int("LEAD_CHECK_IN_MINUTES").pipe(Config.withDefault(180)),
			},
			feedbackUrl: yield* Config.option(Config.Redacted("INTERN_FEEDBACK_URL")),
			githubApiBase: yield* Config.String("GITHUB_API_BASE").pipe(Config.withDefault("https://api.github.com")),
			githubToken: yield* Config.option(Config.Redacted("GITHUB_TOKEN")),
			hireUsers: yield* Config.String("HIRE_USERS").pipe(
				// raygen, niko and Parker Rupe, when HIRE_USERS says nothing else. See HIRE_USERS_DEFAULT.
				Config.withDefault(HIRE_USERS_DEFAULT),
				Config.map((ids) =>
					ids
						.split(",")
						.map((id) => id.trim())
						.filter((id) => id !== ""),
				),
			),
			bugreportUsers: yield* Config.String("BUGREPORT_USERS").pipe(
				Config.withDefault(""),
				Config.map((ids) =>
					ids
						.split(",")
						.map((id) => id.trim())
						.filter((id) => id !== ""),
				),
			),
			claudeToken: yield* Config.option(Config.Redacted("CLAUDE_CODE_OAUTH_TOKEN")),
			channels: yield* Config.String("CHANNELS").pipe(Config.withDefault(CHANNELS_DEFAULT), Config.map(idList)),

			honcho: Option.map(yield* Config.option(Config.Redacted("HONCHO_API_KEY")), (key) => ({
				key,
				workspace: "hack-club-interns",
			})),
		};
	}),
);
