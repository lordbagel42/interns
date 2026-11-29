import { readFileSync } from "node:fs";
import { Effect, Layer, Option, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppConfig } from "./config.ts";
import { Interns } from "./db.ts";
import { Hr } from "./hr.ts";
import { Office } from "./office.ts";
import { Envelope, MessageEvent } from "./slack.ts";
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

const BlockAction = Schema.Struct({
	type: Schema.Literal("block_actions"),
	api_app_id: Schema.String,
	user: Schema.Struct({ id: Schema.String }),
	actions: Schema.Array(Schema.Struct({ action_id: Schema.String, value: Schema.optional(Schema.String) })),
});
const decodeAction = Schema.decodeUnknownEffect(Schema.fromJsonString(BlockAction));

/** Slack interactivity: button clicks arrive as a form with one `payload` field. */
const slackInteractivity = HttpRouter.add(
	"POST",
	"/slack/interactivity",
	Effect.gen(function* () {
		const request = yield* HttpServerRequest.HttpServerRequest;
		const { slackAppId } = yield* AppConfig;
		const hr = yield* Hr;
		const action = yield* decodeAction(new URLSearchParams(yield* request.text).get("payload") ?? "");
		if (action.api_app_id !== slackAppId) return HttpServerResponse.empty({ status: 403 });
		for (const a of action.actions) {
			const [nonce, number] = (a.value ?? "").split(":");
			if (a.action_id === "let_go" && nonce && number)
				yield* hr.letGo({ nonce, number: Number(number), userId: action.user.id });
		}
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
		const { slackUrl } = yield* AppConfig;
		const hr = yield* Hr;
		const all = yield* (yield* Interns).all;
		return yield* HttpServerResponse.json(
			all.map((i) => ({
				number: i.number,
				name: i.name,
				emoji: i.emoji,
				school: i.school,
				status: i.status,
				jobTitle: i.jobTitle,
				mood: i.mood,
				lastWords: i.lastWords,
				hiredAt: i.hiredAt,
				firedAt: i.firedAt,
				tenureMs: i.tenureMs,
				rehires: i.rehires,
				clockedInAt: i.status === "working" ? (hr.clockedIn(i.number) ?? i.hiredAt) : null,
				slack: i.channel.startsWith("D") ? null : `${slackUrl}/archives/${i.channel}/p${i.threadTs.replace(".", "")}`,
			})),
		);
	}),
);

/** The web app (the Wall and transcripts), built from web/ into one self-contained page by `pnpm --dir web build`. */
const app = new URL("../web/dist/index.html", import.meta.url);
const page = Effect.try(() => HttpServerResponse.html(readFileSync(app, "utf8"))).pipe(
	Effect.orElseSucceed(() => HttpServerResponse.text("The web app isn't built.", { status: 503 })),
);

/** The Wall of Former Interns, public. */
const home = HttpRouter.add("GET", "/", page);

/** An intern's read-only transcript. The URL's key is the only thing that grants access. */
const watch = HttpRouter.add("GET", "/interns/:key", page);

const transcript = HttpRouter.add(
	"GET",
	"/api/interns/:key",
	Effect.gen(function* () {
		const { key } = yield* HttpRouter.params;
		const found = yield* (yield* Interns).byViewKey(key ?? "");
		if (Option.isNone(found) || !key) return HttpServerResponse.empty({ status: 404 });
		const i = found.value;
		const steps = yield* (yield* Office).timeline(i.conversationId).pipe(Effect.orElseSucceed(() => []));
		return yield* HttpServerResponse.json({
			intern: {
				number: i.number,
				name: i.name,
				school: i.school,
				status: i.status,
				jobTitle: i.jobTitle,
			},
			steps: steps.map((s) => (s.kind === "tool" ? { ...s, title: toolTitle(s.name, s.args) } : s)),
		});
	}),
);

const health = HttpRouter.add("GET", "/healthz", HttpServerResponse.text("ok"));

export const Routes = Layer.mergeAll(slackEvents, slackInteractivity, wall, home, watch, transcript, health);
