import { Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { AppConfig } from "./config.ts";
import { Interns } from "./db.ts";
import { Hr } from "./hr.ts";
import { Envelope, MessageEvent } from "./slack.ts";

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

/** The Wall of Former Interns, as public data: no task text, channels or requesters. */
const wall = HttpRouter.add(
	"GET",
	"/api/wall",
	Effect.gen(function* () {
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
			})),
		);
	}),
);

const health = HttpRouter.add("GET", "/healthz", HttpServerResponse.text("ok"));

export const Routes = Layer.mergeAll(slackEvents, wall, health);
