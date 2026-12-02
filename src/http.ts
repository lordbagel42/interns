import { readFileSync } from "node:fs";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppConfig } from "./config.ts";
import { Interns } from "./db.ts";
import { Hr } from "./hr.ts";
import { Mailroom } from "./mailroom.ts";
import { mcp } from "./mcp.ts";
import { allowDm, getDmAsk, takeDmAsk } from "./off-limits.ts";
import { Office } from "./office.ts";
import { portrait } from "./persona.ts";
import { Envelope, MessageEvent, Slack } from "./slack.ts";
import { toolTitle } from "./timeline.ts";

const decodeEnvelope = Schema.decodeUnknownEffect(Schema.fromJsonString(Envelope));
const decodeMessage = Schema.decodeUnknownEffect(MessageEvent);

/**
 * Slack Events API. Slack wants a 200 within 3 seconds, so HR's work is forked and this answers at once. The signing
 * secret of Intern HR is not available to us, so HR confirms each message with Slack before acting on it.
 */
const slackEvents = HttpRouter.add(
	"POST",
	"/slack/events",
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const { slackAppId } = yield* AppConfig;
		const hr = yield* Hr;
		const envelope = yield* decodeEnvelope(yield* request.text);
		if (envelope.type === "url_verification") return HttpServerResponse.text(envelope.challenge);
		if (envelope.api_app_id !== slackAppId) return HttpServerResponse.empty({ status: 403 });
		const message = yield* Effect.option(decodeMessage(envelope.event));
		if (message._tag === "Some") yield* hr.handle(message.value);
		return HttpServerResponse.empty();
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.logWarning("bad Slack event", cause).pipe(Effect.as(HttpServerResponse.empty({ status: 400 }))),
		),
	),
);

const Interaction = Schema.Struct({
	type: Schema.Literals(["block_actions", "view_submission"]),
	api_app_id: Schema.String,
	user: Schema.Struct({ id: Schema.String }),
	response_url: Schema.optional(Schema.String),
	actions: Schema.optional(
		Schema.Array(Schema.Struct({ action_id: Schema.String, value: Schema.optional(Schema.String) })),
	),
});
const decodeInteraction = Schema.decodeUnknownEffect(Interaction);

/**
 * Slack interactivity: clicks and form submits arrive as a form with one `payload` field. "Let go" buttons go to HR;
 * everything else is an intern's OpenUI card, which re-renders in the background so Slack gets its answer in time.
 */
const slackInteractivity = HttpRouter.add(
	"POST",
	"/slack/interactivity",
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const { slackAppId, maintainer } = yield* AppConfig;
		const hr = yield* Hr;
		const slack = yield* Slack;
		const payload: unknown = JSON.parse(new URLSearchParams(yield* request.text).get("payload") ?? "");
		const interaction = yield* decodeInteraction(payload);
		if (interaction.api_app_id !== slackAppId) return HttpServerResponse.empty({ status: 403 });
		const letGo = interaction.actions?.find((a) => a.action_id === "let_go");
		const [nonce, number] = (letGo?.value ?? "").split(":");
		const allow = interaction.actions?.find((a) => a.action_id === "allow_dm");
		const ask = allow?.value ? getDmAsk(allow.value) : undefined;
		if (letGo && nonce && number)
			yield* hr.letGo({
				nonce,
				number: Number(number),
				userId: interaction.user.id,
				responseUrl: interaction.response_url,
			});
		// Only the thread's creator, or the maintainer, may let a person into its direct messages. Clicks carry no
		// signature, so a refusal goes to the response URL, and only when it is Slack's own.
		else if (allow && ask) {
			const allowed = interaction.user.id === ask.requester || interaction.user.id === maintainer;
			if (allowed && takeDmAsk(allow.value ?? "")) {
				allowDm(ask.channel, ask.thread, ask.target);
				yield* slack.update(
					ask.channel,
					ask.ts,
					`<@${ask.target}> joins the whitelist for this thread's direct messages. <@${interaction.user.id}> approved.`,
				);
			} else if (!allowed) {
				yield* Effect.logInfo(`allow ${ask.target} for ${ask.thread} refused: only its creator may approve`);
				const url = interaction.response_url ?? "";
				if (url.startsWith("https://hooks.slack.com/"))
					yield* Effect.tryPromise(() =>
						fetch(url, {
							method: "POST",
							headers: { "content-type": "application/json" },
							body: JSON.stringify({
								response_type: "ephemeral",
								replace_original: false,
								text: `Only <@${ask.requester}>, who started this thread, can approve a direct message.`,
							}),
						}),
					).pipe(Effect.ignore);
			}
		} else yield* slack.interact(payload).pipe(Effect.forkDetach());
		return HttpServerResponse.empty();
	}).pipe(
		Effect.catchCause((cause) =>
			Effect.logWarning("bad Slack interaction", cause).pipe(Effect.as(HttpServerResponse.empty({ status: 400 }))),
		),
	),
);

/**
 * The Wall of Former Interns, as public data: no task text or requesters. The Slack link opens only for people who can
 * already see the thread; DMs get none.
 */
const wall = HttpRouter.add(
	"GET",
	"/api/wall",
	Effect.gen(function* () {
		const slackUrl = (yield* Slack).workspaceUrl;
		const hr = yield* Hr;
		const all = yield* (yield* Interns).all;
		return yield* HttpServerResponse.json(
			all.map((i) => ({
				number: i.number,
				name: i.name,
				portrait: portrait(i),
				school: i.school,
				status: i.status,
				jobTitle: i.jobTitle,
				mood: i.mood,
				lastWords: i.lastWords,
				hiredAt: i.hiredAt,
				firedAt: i.firedAt,
				tenureMs: i.tenureMs,
				rehires: i.rehires,
				team: i.team,
				clockedInAt: i.status === "working" ? (hr.clockedIn(i.number) ?? i.hiredAt) : null,
				slack: i.channel.startsWith("D") ? null : `${slackUrl}/archives/${i.channel}/p${i.threadTs.replace(".", "")}`,
			})),
		);
	}),
);

/**
 * The web app (the front page, the Wall and transcripts), built from web/ into one self-contained page by
 * `pnpm --dir web build`.
 */
const app = new URL("../web/dist/index.html", import.meta.url);
const page = Effect.gen(function* () {
	const { ampWidgetUrl } = yield* AppConfig;
	const html = yield* Effect.try(() => readFileSync(app, "utf8"));
	const widget = Option.match(ampWidgetUrl, {
		onNone: () => "",
		onSome: (url) => `<script src="${encodeURI(url)}" async></script>`,
	});
	// After the first <head>, which no inlined script comes before.
	return HttpServerResponse.html(html.replace("<head>", () => `<head>${widget}`));
}).pipe(Effect.orElseSucceed(() => HttpServerResponse.text("The web app isn't built.", { status: 503 })));
/** The same page where search engines are told to stay out: this Slack's interns, and addresses whose key is a secret. */
const privatePage = Effect.map(page, HttpServerResponse.setHeader("x-robots-tag", "noindex"));

/** The front page: what this is, and how to run your own. */
const home = HttpRouter.add("GET", "/", page);

/** The Wall of Former Interns. Anyone with the address may read it. */
const wallPage = HttpRouter.add("GET", "/wall", privatePage);

/** An intern's read-only transcript. The URL's key is the only thing that grants access. */
const watch = HttpRouter.add("GET", "/interns/:key", privatePage);

/** A team's board, through any teammate's transcript key. */
const teamPage = HttpRouter.add("GET", "/teams/:key", privatePage);

const transcript = HttpRouter.add(
	"GET",
	"/api/interns/:key",
	Effect.gen(function* () {
		const { key } = yield* HttpRouter.params;
		const found = yield* (yield* Interns).byViewKey(key ?? "");
		if (Option.isNone(found) || !key) return HttpServerResponse.empty({ status: 404 });
		const i = found.value;
		const hr = yield* Hr;
		const steps = yield* (yield* Office).timeline(i.conversationId).pipe(Effect.orElseSucceed(() => []));
		// Teammates share the Slack thread, so a link to one transcript may lead to the others'.
		const crew = i.team === null ? [] : yield* (yield* Interns).onTeam(i.team);
		return yield* HttpServerResponse.json({
			intern: {
				number: i.number,
				name: i.name,
				school: i.school,
				status: i.status,
				jobTitle: i.jobTitle,
			},
			steps: steps.map((s) => (s.kind === "tool" ? { ...s, title: toolTitle(s.name, s.args) } : s)),
			team:
				crew.length > 1
					? {
							members: crew.map((m) => ({
								number: m.number,
								name: m.name,
								portrait: portrait(m),
								status: m.status,
								jobTitle: m.jobTitle,
								coordinator: m.number === i.team,
								key: m.viewKey,
								clockedInAt: m.status === "working" ? (hr.clockedIn(m.number) ?? m.hiredAt) : null,
								tenureMs: m.tenureMs,
							})),
							...(yield* hr.board(i)),
						}
					: null,
		});
	}),
);

const health = HttpRouter.add("GET", "/healthz", HttpServerResponse.text("ok"));

/** The front page may be indexed; what it shows of this Slack's interns comes from /api, which crawlers skip. */
const robots = HttpRouter.add("GET", "/robots.txt", HttpServerResponse.text("User-agent: *\nDisallow: /api/\n"));

/** The intern-mail Worker's note that an intern got mail. */
const mailArrived = HttpRouter.add(
	"POST",
	"/mail/arrived",
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const real = yield* (yield* Mailroom).arrived(request.headers.authorization, yield* request.json);
		return HttpServerResponse.empty({ status: real ? 204 : 401 });
	}).pipe(Effect.orElseSucceed(() => HttpServerResponse.empty({ status: 400 }))),
);

export const Routes = Layer.mergeAll(
	slackEvents,
	slackInteractivity,
	wall,
	home,
	wallPage,
	robots,
	watch,
	teamPage,
	transcript,
	health,
	mailArrived,
	mcp,
);
