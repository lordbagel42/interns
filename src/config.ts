import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { Config, ConfigProvider, Context, Effect, Layer, Option, type Redacted } from "effect";

/**
 * Who may hire or rehire an intern when HIRE_USERS is not set: raygen, niko and Parker Rupe.
 * raygen's ID is the raygen ID that MAINTAINER in hr.ts also uses.
 * niko gave the other two IDs in the Slack thread. They are in the order niko wrote them.
 */
const HIRE_USERS_DEFAULT = "U08R4KDL6UF,U08SF8MVC82,U08SPJPNKDZ";

const DATA_DIR = Config.String("DATA_DIR").pipe(Config.withDefault(`${process.env.HOME}/.local/share/intern`));

/** Settings that HR's back office changed, in .env format on the volume. They override the environment at boot. */
export const settingsFile = (dataDir: string) => `${dataDir}/settings.env`;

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
		/** A user token with search:read.public, so interns can search Slack without a fresh mention of the bot. */
		readonly slackUserToken: Option.Option<Redacted.Redacted>;
		readonly slackAppId: string;
		/** The Slack workspace's web address, for links to threads on the Wall. */
		readonly slackUrl: string;
		/** OpenAI-compatible base of Fireworks, ending in /inference/v1. */
		readonly llmBase: string;
		readonly llmKey: Redacted.Redacted;
		/** Always "auto": Nexus picks the model. */
		readonly llmModel: string;
		readonly maxInterns: number;
		/** Amp webhook that interns' bug reports go to; reports are refused without it. */
		readonly feedbackUrl: Option.Option<Redacted.Redacted>;
		/** Amp webhook that fired interns' exit reports go to; no exit interviews without it. */
		readonly exitReportUrl: Option.Option<Redacted.Redacted>;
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
		/** Shared with the intern-mail Worker (mail/): it signs mailbox keys and the Worker's notes; email is off without it. */
		readonly mailSecret: Option.Option<Redacted.Redacted>;
		/** The intern-mail Worker, where HR opens each intern's mailbox. */
		readonly mailUrl: string;
		/** Shared with the intern-sites Worker (sites/): it signs each intern's site key; publishing is off without it. */
		readonly sitesSecret: Option.Option<Redacted.Redacted>;
		/** Slack user IDs, besides raygen, that Intern HR's back office takes orders from: logs, settings, any HR message. */
		readonly hrAdmins: ReadonlyArray<string>;
		/** Bearer token for the /mcp endpoint, where Amp takes desks out of order; the endpoint is off without it. */
		readonly mcpToken: Option.Option<Redacted.Redacted>;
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
		const dataDir = yield* DATA_DIR;
		mkdirSync(dataDir, { recursive: true });
		return {
			port: yield* Config.Port("PORT").pipe(Config.withDefault(8080)),
			publicUrl: yield* Config.String("PUBLIC_URL").pipe(Config.withDefault("https://interns.raygen.dev")),
			dataDir,
			spritesToken: yield* Config.Redacted("SPRITES_TOKEN"),
			slackToken: yield* Config.Redacted("SLACK_BOT_TOKEN"),
			slackUserToken: yield* Config.option(Config.Redacted("SLACK_USER_TOKEN")),
			slackAppId: yield* Config.String("SLACK_APP_ID").pipe(Config.withDefault("A0CMKDGNZ43")),
			slackUrl: yield* Config.String("SLACK_URL").pipe(Config.withDefault("https://hackclub.slack.com")),
			llmBase: yield* Config.String("LLM_BASE").pipe(Config.withDefault("https://api.fireworks.ai/inference/v1")),
			llmKey: yield* Config.Redacted("NEXUS_API_KEY"),
			llmModel: yield* Config.String("LLM_MODEL").pipe(Config.withDefault("auto")),
			// Matches the Sprites Free plan's 3 Sprites, so working interns alone never fill every desk.
			maxInterns: yield* Config.Int("MAX_INTERNS").pipe(Config.withDefault(3)),
			feedbackUrl: yield* Config.option(Config.Redacted("INTERN_FEEDBACK_URL")),
			exitReportUrl: yield* Config.option(Config.Redacted("INTERN_EXIT_REPORT_URL")),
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
			mailSecret: yield* Config.option(Config.Redacted("MAIL_SECRET")),
			mcpToken: yield* Config.option(Config.Redacted("MCP_TOKEN")),
			mailUrl: yield* Config.String("MAIL_URL").pipe(Config.withDefault("https://intern-mail.raygen.dev")),
			sitesSecret: yield* Config.option(Config.Redacted("SITES_SECRET")),
			honcho: Option.map(yield* Config.option(Config.Redacted("HONCHO_API_KEY")), (key) => ({
				key,
				workspace: "hack-club-interns",
			})),
			hrAdmins: yield* Config.String("HR_ADMINS").pipe(
				Config.withDefault(""),
				Config.map((ids) =>
					ids
						.split(",")
						.map((id) => id.trim())
						.filter((id) => id !== ""),
				),
			),
		};
	}).pipe(
		Effect.provideServiceEffect(
			ConfigProvider.ConfigProvider,
			Effect.gen(function* () {
				const settings = settingsFile(yield* DATA_DIR);
				const overrides = existsSync(settings) ? parseEnv(readFileSync(settings, "utf8")) : {};
				// process.env only types its values as possibly undefined; it never holds one.
				return ConfigProvider.fromEnv({ env: { ...process.env, ...overrides } as Record<string, string> });
			}),
		),
	),
);
