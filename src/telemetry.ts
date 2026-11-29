import { type Attributes, context, metrics, type Span, SpanStatusCode, trace } from "@opentelemetry/api";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";
import { startNodeSdk } from "@opentelemetry/sdk-node";
import { Effect } from "effect";

/**
 * OpenTelemetry for the front desk: traces, metrics and logs for everything that happens.
 * The SDK starts when this module loads, before the rest of the process, so the automatic
 * instrumentation for HTTP, fetch and the other Node modules is in place first. main.ts
 * imports it on its first line.
 *
 * Axiom receives the data over OTLP when AXIOM_TOKEN is set: AXIOM_DATASET for traces, and
 * AXIOM_METRICS_DATASET and AXIOM_LOGS_DATASET for the other two, since Axiom keeps them apart. Without the token the SDK
 * stays off, and every span and metric below becomes a no-op.
 */
const SERVICE = "intern-front-desk";
const AXIOM_URL = "https://api.axiom.co";
const DEFAULT_DATASET = "intern";

export const telemetryOn = (): boolean => Boolean(process.env.AXIOM_TOKEN);

/** Axiom reads the token and the dataset from these headers on every OTLP request. */
const useAxiom = () => {
	const token = process.env.AXIOM_TOKEN;
	if (!token) return false;
	const dataset = process.env.AXIOM_DATASET ?? DEFAULT_DATASET;
	// Axiom needs one dataset for each kind of data: an otel traces dataset also takes spans only.
	const metrics = process.env.AXIOM_METRICS_DATASET ?? `${dataset}-metrics`;
	const logs = process.env.AXIOM_LOGS_DATASET ?? `${dataset}-logs`;
	const headers = (target: string) => `Authorization=Bearer ${token},X-Axiom-Dataset=${target}`;
	process.env.OTEL_EXPORTER_OTLP_ENDPOINT ??= process.env.AXIOM_URL ?? AXIOM_URL;
	process.env.OTEL_EXPORTER_OTLP_HEADERS ??= headers(dataset);
	// Each signal reads its own headers first; without these, metrics and logs land in the traces dataset.
	process.env.OTEL_EXPORTER_OTLP_METRICS_HEADERS ??= headers(metrics);
	process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS ??= headers(logs);
	process.env.OTEL_TRACES_EXPORTER ??= "otlp";
	process.env.OTEL_METRICS_EXPORTER ??= "otlp";
	process.env.OTEL_LOGS_EXPORTER ??= "otlp";
	return true;
};

/** The HTTP request for a health check says nothing about HR's work; keep it out of the traces. */
const quiet = new Set(["/healthz"]);

type Telemetry = ReturnType<typeof startNodeSdk>;

const start = (): Telemetry | undefined => {
	if (!useAxiom()) return undefined;
	process.env.OTEL_SERVICE_NAME ??= SERVICE;
	process.env.OTEL_RESOURCE_ATTRIBUTES ??= `service.version=${process.env.FLY_IMAGE_REF ?? "dev"}`;
	process.env.OTEL_NODE_RESOURCE_DETECTORS ??= "host,process,service";
	// Keep a slow Axiom from holding the process open, and give a batch 30 s to leave before a deploy stops it.
	process.env.OTEL_BSP_SCHEDULE_DELAY ??= "5000";
	process.env.OTEL_BSP_EXPORT_TIMEOUT ??= "30000";
	return startNodeSdk({
		instrumentations: [
			getNodeAutoInstrumentations({
				// The file system instrumentation makes one span for every read, and HR reads many files.
				"@opentelemetry/instrumentation-fs": { enabled: false },
				"@opentelemetry/instrumentation-http": {
					ignoreIncomingRequestHook: (request) => quiet.has(request.url ?? ""),
				},
			}),
		],
	});
};

const sdk = start();

const tracer = trace.getTracer(SERVICE);
const meter = metrics.getMeter(SERVICE);

/** Counters and histograms that the code below records. */
const counters = {
	hires: meter.createCounter("intern.hires", { description: "Interns hired, including teammates and rehires." }),
	fired: meter.createCounter("intern.fired", { description: "Interns fired, by mood and result." }),
	llm: meter.createCounter("llm.requests", { description: "Requests to a model, by provider, model and result." }),
	slack: meter.createCounter("slack.calls", { description: "Calls to the Slack Web API, by method and result." }),
	tools: meter.createCounter("intern.tool.calls", { description: "Tool calls by an intern's agent loop, by tool." }),
};
const duration = meter.createHistogram("operation.duration", {
	description: "Duration of a traced operation.",
	unit: "ms",
});

/** Record one count, for example `count("intern.hires", { team: true })`. */
export const count = (name: keyof typeof counters, attributes: Attributes = {}, value = 1): void => {
	counters[name].add(value, attributes);
};

/** Record how long an operation took, in milliseconds. */
export const observe = (name: string, ms: number, attributes: Attributes = {}): void => {
	duration.record(ms, { ...attributes, operation: name });
};

const describe = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/** Run one async function inside a span. An error marks the span failed, then it goes on to the caller. */
export const withSpan = async <A>(
	name: string,
	attributes: Attributes,
	body: (span: Span) => Promise<A>,
): Promise<A> => {
	const span = tracer.startSpan(name, { attributes }, context.active());
	const started = Date.now();
	try {
		const value = await context.with(trace.setSpan(context.active(), span), () => body(span));
		span.setStatus({ code: SpanStatusCode.OK });
		return value;
	} catch (e) {
		span.recordException(e instanceof Error ? e : String(e));
		span.setStatus({ code: SpanStatusCode.ERROR, message: describe(e) });
		throw e;
	} finally {
		observe(name, Date.now() - started, attributes);
		span.end();
	}
};

/** Run one Effect inside a span. The span follows the Effect's success or failure. */
export const traced = <A, E, R>(
	name: string,
	attributes: Attributes,
	effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
	Effect.acquireUseRelease(
		Effect.sync(() => {
			const span = tracer.startSpan(name, { attributes }, context.active());
			return { span, started: Date.now() };
		}),
		({ span }) =>
			effect.pipe(
				Effect.tap(() => Effect.sync(() => span.setStatus({ code: SpanStatusCode.OK }))),
				Effect.tapError((e) =>
					Effect.sync(() => {
						span.recordException(describe(e));
						span.setStatus({ code: SpanStatusCode.ERROR, message: describe(e) });
					}),
				),
			),
		({ span, started }) =>
			Effect.sync(() => {
				observe(name, Date.now() - started, attributes);
				span.end();
			}),
	);

/** Add a note to the span that is running now, when there is one. */
export const annotate = (attributes: Attributes): void => {
	const span = trace.getActiveSpan();
	if (span) span.setAttributes(attributes);
};

/**
 * Flushes and stops the SDK. main.ts runs it as the last finalizer, after the drain in office.ts, so spans from the
 * drain also leave. Do not add a SIGTERM handler here: NodeRuntime.runMain already handles SIGTERM and SIGINT, and a
 * process.exit() here would cut off the drain.
 */
export const shutdownTelemetry = (): Promise<void> => sdk?.shutdown() ?? Promise.resolve();
