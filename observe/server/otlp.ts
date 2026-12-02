/** Decodes OTLP/HTTP JSON requests (traces, logs and metrics) into flat rows. */

type AnyValue = {
	stringValue?: string;
	boolValue?: boolean;
	intValue?: string | number;
	doubleValue?: number;
	bytesValue?: string;
	arrayValue?: { values?: AnyValue[] };
	kvlistValue?: { values?: KeyValue[] };
};
type KeyValue = { key: string; value?: AnyValue };
export type Attributes = Record<string, unknown>;

export const anyValue = (v: AnyValue | undefined): unknown => {
	if (!v) return null;
	if (v.stringValue !== undefined) return v.stringValue;
	if (v.boolValue !== undefined) return v.boolValue;
	if (v.intValue !== undefined) return Number(v.intValue);
	if (v.doubleValue !== undefined) return v.doubleValue;
	if (v.bytesValue !== undefined) return v.bytesValue;
	if (v.arrayValue) return (v.arrayValue.values ?? []).map(anyValue);
	if (v.kvlistValue) return attributesOf(v.kvlistValue.values);
	return null;
};
export const attributesOf = (list: KeyValue[] | undefined): Attributes =>
	Object.fromEntries((list ?? []).map((kv) => [kv.key, anyValue(kv.value)]));
export const text = (v: unknown): string =>
	v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);

/** Nanoseconds since the epoch, as OTLP sends them, to milliseconds with a fraction. */
const ms = (ns: string | number | undefined) => Number(BigInt(ns ?? 0) / 1000n) / 1000;

type Resource = { resource?: { attributes?: KeyValue[] } };
type Scope = { scope?: { name?: string } };

export type SpanRow = {
	traceId: string;
	spanId: string;
	parentId: string | null;
	name: string;
	service: string;
	kind: number;
	start: number;
	duration: number;
	status: "ok" | "error" | "unset";
	statusMessage: string;
	attributes: Attributes;
	events: { name: string; time: number; attributes: Attributes }[];
	scope: string;
	version: string;
};

export const decodeTraces = (body: {
	resourceSpans?: (Resource & {
		scopeSpans?: (Scope & {
			spans?: {
				traceId?: string;
				spanId?: string;
				parentSpanId?: string;
				name?: string;
				kind?: number;
				startTimeUnixNano?: string;
				endTimeUnixNano?: string;
				attributes?: KeyValue[];
				events?: { name?: string; timeUnixNano?: string; attributes?: KeyValue[] }[];
				status?: { code?: number; message?: string };
			}[];
		})[];
	})[];
}): SpanRow[] =>
	(body.resourceSpans ?? []).flatMap((rs) => {
		const resource = attributesOf(rs.resource?.attributes);
		return (rs.scopeSpans ?? []).flatMap((ss) =>
			(ss.spans ?? []).map((s): SpanRow => {
				const start = ms(s.startTimeUnixNano);
				return {
					traceId: s.traceId ?? "",
					spanId: s.spanId ?? "",
					parentId: s.parentSpanId || null,
					name: s.name ?? "",
					service: text(resource["service.name"]) || "unknown",
					kind: s.kind ?? 0,
					start,
					duration: Math.max(0, ms(s.endTimeUnixNano) - start),
					status: s.status?.code === 2 ? "error" : s.status?.code === 1 ? "ok" : "unset",
					statusMessage: s.status?.message ?? "",
					attributes: attributesOf(s.attributes),
					events: (s.events ?? []).map((e) => ({
						name: e.name ?? "",
						time: ms(e.timeUnixNano),
						attributes: attributesOf(e.attributes),
					})),
					scope: ss.scope?.name ?? "",
					version: text(resource["service.version"]),
				};
			}),
		);
	});

export type LogRow = {
	time: number;
	severityNumber: number;
	severity: string;
	body: string;
	traceId: string | null;
	spanId: string | null;
	service: string;
	scope: string;
	attributes: Attributes;
};

const severityName = (n: number) =>
	n >= 21 ? "fatal" : n >= 17 ? "error" : n >= 13 ? "warn" : n >= 9 ? "info" : n >= 5 ? "debug" : "trace";

export const decodeLogs = (body: {
	resourceLogs?: (Resource & {
		scopeLogs?: (Scope & {
			logRecords?: {
				timeUnixNano?: string;
				observedTimeUnixNano?: string;
				severityNumber?: number;
				body?: AnyValue;
				attributes?: KeyValue[];
				traceId?: string;
				spanId?: string;
			}[];
		})[];
	})[];
}): LogRow[] =>
	(body.resourceLogs ?? []).flatMap((rl) => {
		const resource = attributesOf(rl.resource?.attributes);
		return (rl.scopeLogs ?? []).flatMap((sl) =>
			(sl.logRecords ?? []).map((r): LogRow => {
				const attributes = attributesOf(r.attributes);
				// Effect's logger repeats the ids it already put on the record.
				delete attributes.traceId;
				delete attributes.spanId;
				const value = anyValue(r.body);
				const severityNumber = r.severityNumber ?? 9;
				return {
					time: ms(r.timeUnixNano && r.timeUnixNano !== "0" ? r.timeUnixNano : r.observedTimeUnixNano),
					severityNumber,
					severity: severityName(severityNumber),
					body: Array.isArray(value) ? value.map(text).join(" ") : text(value),
					traceId: r.traceId || null,
					spanId: r.spanId || null,
					service: text(resource["service.name"]) || "unknown",
					scope: sl.scope?.name ?? "",
					attributes,
				};
			}),
		);
	});

export type PointRow = {
	name: string;
	unit: string;
	kind: "gauge" | "sum" | "histogram";
	service: string;
	attributes: Attributes;
	time: number;
	value: number;
	count: number | null;
	min: number | null;
	max: number | null;
};

type NumberPoint = { attributes?: KeyValue[]; timeUnixNano?: string; asDouble?: number; asInt?: string | number };
type HistogramPoint = {
	attributes?: KeyValue[];
	timeUnixNano?: string;
	count?: string | number;
	sum?: number;
	min?: number;
	max?: number;
};

/** Gauges and sums keep their value; a histogram keeps its count, sum, min and max, and its mean as the value. */
export const decodeMetrics = (body: {
	resourceMetrics?: (Resource & {
		scopeMetrics?: (Scope & {
			metrics?: {
				name?: string;
				unit?: string;
				gauge?: { dataPoints?: NumberPoint[] };
				sum?: { dataPoints?: NumberPoint[] };
				histogram?: { dataPoints?: HistogramPoint[] };
			}[];
		})[];
	})[];
}): PointRow[] =>
	(body.resourceMetrics ?? []).flatMap((rm) => {
		const service = text(attributesOf(rm.resource?.attributes)["service.name"]) || "unknown";
		return (rm.scopeMetrics ?? []).flatMap((sm) =>
			(sm.metrics ?? []).flatMap((m): PointRow[] => {
				const base = { name: m.name ?? "", unit: m.unit ?? "", service };
				const numbers = m.gauge ?? m.sum;
				if (numbers)
					return (numbers.dataPoints ?? []).map((p) => ({
						...base,
						kind: m.gauge ? "gauge" : "sum",
						attributes: attributesOf(p.attributes),
						time: ms(p.timeUnixNano),
						value: Number(p.asDouble ?? p.asInt ?? 0),
						count: null,
						min: null,
						max: null,
					}));
				return (m.histogram?.dataPoints ?? []).map((p) => {
					const count = Number(p.count ?? 0);
					return {
						...base,
						kind: "histogram",
						attributes: attributesOf(p.attributes),
						time: ms(p.timeUnixNano),
						value: count ? (p.sum ?? 0) / count : 0,
						count,
						min: p.min ?? null,
						max: p.max ?? null,
					};
				});
			}),
		);
	});
