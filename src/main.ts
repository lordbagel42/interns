import "./telemetry.ts";
import { createServer } from "node:http";
import { OtelTracer } from "@effect/opentelemetry";
import { NodeHttpServer, NodeRuntime } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { BackOffice } from "./back-office.ts";
import { AppConfig, AppConfigLive } from "./config.ts";
import { DbLive, Interns } from "./db.ts";
import { Github } from "./github.ts";
import { Hr } from "./hr.ts";
import { Routes } from "./http.ts";
import { Llm } from "./llm.ts";
import { Mailroom } from "./mailroom.ts";
import { Memory } from "./memory.ts";
import { Office } from "./office.ts";
import { Slack } from "./slack.ts";
import { shutdownTelemetry } from "./telemetry.ts";

const Base = Mailroom.layer.pipe(
	Layer.provideMerge(Layer.mergeAll(Interns.layer, Slack.layer, Office.layer, Memory.layer, Github.layer)),
	Layer.provideMerge(Llm.layer),
	Layer.provideMerge(DbLive),
	Layer.provideMerge(AppConfigLive),
);

const App = Hr.layer.pipe(Layer.provideMerge(BackOffice.layer), Layer.provideMerge(Base));

/** On boot, interns who were mid-shift when the process stopped lose their desk. */
const Recover = Layer.effectDiscard(
	Effect.gen(function* () {
		const hr = yield* Hr;
		yield* hr.recover.pipe(Effect.forkDetach());
	}),
);

const Server = Effect.gen(function* () {
	const { port } = yield* AppConfig;
	return HttpRouter.serve(Routes).pipe(Layer.provide(NodeHttpServer.layer(createServer, { port })));
});

/** Built first and released last, so the SDK flushes after every other finalizer (the drain too). */
const Telemetry = Layer.effectDiscard(Effect.addFinalizer(() => Effect.promise(shutdownTelemetry)));

Layer.unwrap(Server).pipe(
	Layer.merge(Recover),
	Layer.provide(App),
	Layer.provide(OtelTracer.layerGlobal),
	Layer.provide(Telemetry),
	Layer.launch,
	NodeRuntime.runMain,
);
