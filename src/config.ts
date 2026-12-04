import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { Config, ConfigProvider, Context, Effect, Layer, Option, type Redacted } from "effect";

/** Where people reach the front desk when PUBLIC_URL says nothing: the Fly app's own address, or this machine. */
const PUBLIC_URL_DEFAULT = process.env.FLY_APP_NAME
	? `https://${process.env.FLY_APP_NAME}.fly.dev`
	: `http://localhost:${process.env.PORT ?? 8080}`;

/** Slack user IDs from a comma-separated setting. */
const userIds = (name: string) =>
	Config.String(name).pipe(
		Config.withDefault(""),
		Config.map((ids) =>
			ids
				.split(",")
				.map((id) => id.trim())
				.filter((id) => id !== ""),
		),
	);

const DATA_DIR = Config.String("DATA_DIR").pipe(Config.withDefault(`${process.env.HOME}/.local/share/intern`));

/** Settings that HR's back office changed, in .env format on the volume. They override the environment at boot. */
export const settingsFile = (dataDir: string) => `${dataDir}/settings.env`;

/**
 * Who may do what, read from the settings file at every call so HR's back office changes it without a restart.
 * HIRE_USERS is the whitelist (empty: off, everyone is on it); GUEST_HIRING=true lets people off it hire too, but not fire
 * an intern early or let one go for a desk; AUTO_JOIN_USERS may get HR into a channel it is not in by saying "intern"
 * there (unset: the maintainer; empty: nobody); INTERN_BROADCASTS=false stops interns' @channel, @here and @everyone pings;
 * DM_BLACKLIST adds the member IDs nobody may send a direct message to; the members of the staff user group are always blocked.
 * BANNED_USERS may not hire, rehire, or message or steer interns, and their teams hire no more (the maintainer never is).
 * TEAM_LIMIT (default 30) and GUEST_TEAM_LIMIT (default 5) cap how many interns one team ever has, its lead included.
 */
export const makeAccess = (dataDir: string, maintainer: string) => {
	const setting = (name: string) => {
		const file = settingsFile(dataDir);
		const overrides = existsSync(file) ? parseEnv(readFileSync(file, "utf8")) : {};
		return overrides[name] ?? process.env[name];
	};
	const ids = (name: string) =>
		(setting(name) ?? "")
			.split(",")
			.map((id) => id.trim())
			.filter((id) => id !== "");
	const whitelisted = (user: string) => {
		const list = ids("HIRE_USERS");
		return list.length === 0 || user === maintainer || list.includes(user);
	};
	const limit = (name: string, fallback: number) => {
		const n = Number.parseInt(setting(name) ?? "", 10);
		return Number.isFinite(n) && n >= 1 ? n : fallback;
	};
	return {
		/** Banned: HR declines everything they ask of it or its interns. */
		banned: (user: string) => user !== maintainer && ids("BANNED_USERS").includes(user),
		/** The member IDs on BANNED_USERS. */
		bannedUsers: () => ids("BANNED_USERS").filter((id) => id !== maintainer),
		/** The whitelist's member IDs, the maintainer included; empty when the whitelist is off. */
		whitelist: () => (ids("HIRE_USERS").length === 0 ? [] : [maintainer, ...ids("HIRE_USERS")]),
		/** The most interns one team may ever have: TEAM_LIMIT, or GUEST_TEAM_LIMIT for a guest's team. */
		teamLimit: (guest: boolean) => (guest ? limit("GUEST_TEAM_LIMIT", 5) : limit("TEAM_LIMIT", 30)),
		/** On the whitelist: may hire and let an intern go for a desk. */
		whitelisted,
		canHire: (user: string) => whitelisted(user) || setting("GUEST_HIRING")?.trim().toLowerCase() === "true",
		autoJoins: (user: string) =>
			user !== "" &&
			(setting("AUTO_JOIN_USERS") === undefined ? user === maintainer : ids("AUTO_JOIN_USERS").includes(user)),
		/** Whether an intern's "<!channel>", "<!here>" or "<!everyone>" pings the channel. On unless set to false. */
		broadcasts: () => setting("INTERN_BROADCASTS")?.trim().toLowerCase() !== "false",
		/** The member IDs nobody may send a direct message to, read at every post so a change needs no restart. */
		blockedDms: () => ids("DM_BLACKLIST"),
	};
};

/**
 * Everything the front desk reads from its environment. Other people run this code unchanged on their own Slack, Fly and
 * Sprites accounts (SELFHOST.md), so a setting must not default to one person, workspace or domain. The mail and sites
 * add-ons still do (MAIL_URL, and the domains in mailroom.ts and sites/); both stay off until their secret is set.
 */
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
		/** The Slack app's ID (A…). Events and clicks that name another app are refused. */
		readonly slackAppId: string;
		/** The Slack workspace's web address, for links to threads; Slack's own answer is used without it. */
		readonly slackUrl: Option.Option<string>;
		/** Where the interns work, as in "an intern at Hack Club"; the Slack workspace's name is used without it. */
		readonly orgName: Option.Option<string>;
		/**
		 * The Slack user ID of whoever runs this front desk. They may always hire, fire anyone's intern, file a BUGREPORT
		 * and give the back office orders. "" means nobody has those rights by default.
		 */
		readonly maintainer: string;
		/** A semoji service that searches this Slack's custom emoji; interns use plain emoji without it. */
		readonly semojiUrl: Option.Option<string>;
		/** The script of an Amp feedback widget, loaded on every page of the web app; none without it. */
		readonly ampWidgetUrl: Option.Option<string>;
		/** OpenAI-compatible base of Fireworks, ending in /inference/v1. */
		readonly llmBase: string;
		readonly llmKey: Redacted.Redacted;
		/** Always "auto": Nexus picks the model. */
		readonly llmModel: string;
		readonly maxInterns: number;
		/** How old a desk's Sprite gets before HR rebuilds it from scratch while it's free; 0 never does. */
		readonly maintenanceHours: number;
		/** Amp webhook that interns' bug reports go to; reports are refused without it. */
		readonly feedbackUrl: Option.Option<Redacted.Redacted>;
		/** Amp webhook that fired interns' exit reports go to; no exit interviews without it. */
		readonly exitReportUrl: Option.Option<Redacted.Redacted>;
		/** Where HR reads GitHub events for interns' subscriptions; a gateway base URL works here too. */
		readonly githubApiBase: string;
		/** Read-only GitHub token for those subscriptions; watching is off without one. */
		readonly githubToken: Option.Option<Redacted.Redacted>;
		/** Extra Slack user IDs, besides the maintainer, allowed to file a BUGREPORT in an intern's thread. */
		readonly bugreportUsers: ReadonlyArray<string>;
		/** HIRE_USERS, GUEST_HIRING and AUTO_JOIN_USERS, read live so the back office changes them without a restart. */
		readonly access: ReturnType<typeof makeAccess>;
		/** A Claude Code OAuth token from `claude setup-token`, for the senior engineer; off without it. */
		readonly claudeToken: Option.Option<Redacted.Redacted>;
		/** Shared with the intern-mail Worker (mail/): it signs mailbox keys and the Worker's notes; email is off without it. */
		readonly mailSecret: Option.Option<Redacted.Redacted>;
		/** The intern-mail Worker, where HR opens each intern's mailbox. */
		readonly mailUrl: string;
		/** Shared with the intern-sites Worker (sites/): it signs each intern's site key; publishing is off without it. */
		readonly sitesSecret: Option.Option<Redacted.Redacted>;
		/** Slack user IDs, besides the maintainer, that Intern HR's back office takes orders from: logs, settings, any HR message. */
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
		const maintainer = yield* Config.String("MAINTAINER").pipe(Config.withDefault(""));
		return {
			port: yield* Config.Port("PORT").pipe(Config.withDefault(8080)),
			publicUrl: yield* Config.String("PUBLIC_URL").pipe(Config.withDefault(PUBLIC_URL_DEFAULT)),
			dataDir,
			spritesToken: yield* Config.Redacted("SPRITES_TOKEN"),
			slackToken: yield* Config.Redacted("SLACK_BOT_TOKEN"),
			slackUserToken: yield* Config.option(Config.Redacted("SLACK_USER_TOKEN")),
			slackAppId: yield* Config.String("SLACK_APP_ID"),
			slackUrl: yield* Config.option(Config.String("SLACK_URL")),
			orgName: yield* Config.option(Config.String("ORG_NAME")),
			maintainer,
			semojiUrl: yield* Config.option(Config.String("SEMOJI_URL")),
			ampWidgetUrl: yield* Config.option(Config.String("AMP_WIDGET_URL")),
			llmBase: yield* Config.String("LLM_BASE").pipe(Config.withDefault("https://api.fireworks.ai/inference/v1")),
			llmKey: yield* Config.Redacted("NEXUS_API_KEY"),
			llmModel: yield* Config.String("LLM_MODEL").pipe(Config.withDefault("auto")),
			// Matches the Sprites Free plan's 3 Sprites, so working interns alone never fill every desk.
			maxInterns: yield* Config.Int("MAX_INTERNS").pipe(Config.withDefault(3)),
			// Sprites wedge after enough checkpoint restores, so each free desk is rebuilt from scratch this often; 0 turns it off.
			maintenanceHours: yield* Config.Number("DESK_MAINTENANCE_HOURS").pipe(Config.withDefault(6)),
			feedbackUrl: yield* Config.option(Config.Redacted("INTERN_FEEDBACK_URL")),
			exitReportUrl: yield* Config.option(Config.Redacted("INTERN_EXIT_REPORT_URL")),
			githubApiBase: yield* Config.String("GITHUB_API_BASE").pipe(Config.withDefault("https://api.github.com")),
			githubToken: yield* Config.option(Config.Redacted("GITHUB_TOKEN")),
			bugreportUsers: yield* userIds("BUGREPORT_USERS"),
			claudeToken: yield* Config.option(Config.Redacted("CLAUDE_CODE_OAUTH_TOKEN")),
			mailSecret: yield* Config.option(Config.Redacted("MAIL_SECRET")),
			mcpToken: yield* Config.option(Config.Redacted("MCP_TOKEN")),
			mailUrl: yield* Config.String("MAIL_URL").pipe(Config.withDefault("https://intern-mail.raygen.dev")),
			sitesSecret: yield* Config.option(Config.Redacted("SITES_SECRET")),
			honcho: Option.map(yield* Config.option(Config.Redacted("HONCHO_API_KEY")), (key) => ({
				key,
				workspace: "hack-club-interns",
			})),
			hrAdmins: yield* userIds("HR_ADMINS"),
			access: makeAccess(dataDir, maintainer),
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
