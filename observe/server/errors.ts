import { createHash } from "node:crypto";
import { type Attributes, type LogRow, type SpanRow, text } from "./otlp.ts";
import { db } from "./store.ts";

/**
 * Error groups. Every failed span and every log record at ERROR or worse is an occurrence, grouped by a fingerprint.
 * When a group is new, or fails again after it was marked fixed, it is posted with its latest occurrence and trace to
 * ERROR_WEBHOOK_URL, which steers it into the Amp thread that fixes errors.
 */
const webhook = process.env.ERROR_WEBHOOK_URL;
/** A group is reported this long after it first shows up, so the rest of its trace has arrived. */
const SETTLE_MS = 60_000;
/** At most one report this often: Amp's webhooks take 10 events a minute. */
const SEND_EVERY_MS = 10_000;
const KEEP_OCCURRENCES = 50;

/** Ids, numbers, timestamps and quoted values change between occurrences of one error; the fingerprint ignores them. */
const normalize = (message: string): string =>
	message
		.split("\n")[0]
		.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
		.replace(/\b[0-9a-f]*\d[0-9a-f]*\b/gi, (m) => (m.length >= 6 ? "<id>" : m))
		.replace(/\d+(\.\d+)?/g, "<n>")
		.replace(/(["'`]).{0,200}?\1/g, "<str>")
		.slice(0, 300);

type Occurrence = {
	service: string;
	kind: "span" | "log";
	name: string;
	type: string;
	message: string;
	at: number;
	traceId?: string;
	spanId?: string;
	detail: Attributes;
};

const fingerprintOf = (o: Occurrence): string =>
	createHash("sha256")
		// A failed Effect span's parents fail with the same error, so a span's own name only counts when it says nothing else.
		.update([o.service, o.kind, o.type, o.message ? normalize(o.message) : o.name].join("\u0000"))
		.digest("hex")
		.slice(0, 16);

const fromSpan = (s: SpanRow): Occurrence => {
	const exception = s.events.find((e) => e.name === "exception")?.attributes ?? {};
	return {
		service: s.service,
		kind: "span",
		// An HTTP span fails without a message; its host and status code tell its failures apart.
		name: [s.name, s.attributes["server.address"], s.attributes["http.response.status_code"]]
			.filter((part) => part !== undefined && part !== null && part !== "")
			.join(" "),
		type: text(exception["exception.type"]),
		message: text(exception["exception.message"]) || s.statusMessage,
		at: Math.floor(s.start + s.duration),
		traceId: s.traceId || undefined,
		spanId: s.spanId || undefined,
		detail: {
			scope: s.scope,
			span: s.name,
			status: s.statusMessage,
			durationMs: s.duration,
			attributes: s.attributes,
			stacktrace: exception["exception.stacktrace"],
		},
	};
};

const fromLog = (l: LogRow): Occurrence => {
	const exception = text(l.attributes["exception.message"]);
	return {
		service: l.service,
		kind: "log",
		name: l.severity === "fatal" ? "FATAL" : "Error",
		type: text(l.attributes["exception.type"]),
		// The log line names what failed; the exception says how. Both make the group.
		message: exception && !l.body.includes(exception) ? `${l.body} | ${exception}` : l.body,
		at: Math.floor(l.time),
		traceId: l.traceId ?? undefined,
		spanId: l.spanId ?? undefined,
		detail: {
			scope: l.scope,
			severity: l.severity,
			body: l.body,
			attributes: l.attributes,
			stacktrace: l.attributes["exception.stacktrace"],
		},
	};
};

export type ErrorRow = {
	fingerprint: string;
	service: string;
	kind: string;
	name: string;
	type: string;
	message: string;
	first_seen: number;
	last_seen: number;
	count: number;
	status: string;
	note: string | null;
	changed_at: number | null;
	pending_since: number | null;
	regression: number;
	reports: number;
};

const getError = db.prepare("SELECT * FROM errors WHERE fingerprint = ?");
const insertError = db.prepare(
	`INSERT INTO errors (fingerprint, service, kind, name, type, message, first_seen, last_seen, count, pending_since)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
);
const seenAgain = db.prepare(
	"UPDATE errors SET last_seen = max(last_seen, ?), count = count + 1 WHERE fingerprint = ?",
);
const reopen = db.prepare(
	"UPDATE errors SET status = 'open', regression = 1, pending_since = ?, changed_at = ? WHERE fingerprint = ?",
);
const insertOccurrence = db.prepare(
	"INSERT INTO occurrences (fingerprint, at, trace_id, span_id, detail) VALUES (?, ?, ?, ?, ?)",
);
const trimOccurrences = db.prepare(
	`DELETE FROM occurrences WHERE fingerprint = ? AND id NOT IN
	(SELECT id FROM occurrences WHERE fingerprint = ? ORDER BY at DESC LIMIT ${KEEP_OCCURRENCES})`,
);

const record = (o: Occurrence) => {
	const fp = fingerprintOf(o);
	const row = getError.get(fp) as ErrorRow | undefined;
	if (!row) insertError.run(fp, o.service, o.kind, o.name, o.type, o.message.slice(0, 2000), o.at, o.at, Date.now());
	else {
		seenAgain.run(o.at, fp);
		// A group marked fixed that fails again after the fix is a regression, and is reported again.
		if (row.status === "fixed" && o.at > (row.changed_at ?? 0)) reopen.run(Date.now(), Date.now(), fp);
	}
	insertOccurrence.run(fp, o.at, o.traceId ?? null, o.spanId ?? null, JSON.stringify(o.detail).slice(0, 32_000));
	trimOccurrences.run(fp, fp);
};

/** Called in the same transaction that saves the rows. */
export const recordErrors = (spans: SpanRow[], logs: LogRow[]) => {
	for (const s of spans) if (s.status === "error") record(fromSpan(s));
	for (const l of logs) if (l.severityNumber >= 17) record(fromLog(l));
};

export const occurrencesOf = (fp: string, limit: number) =>
	(
		db
			.prepare("SELECT at, trace_id, span_id, detail FROM occurrences WHERE fingerprint = ? ORDER BY at DESC LIMIT ?")
			.all(fp, limit) as { at: number; trace_id: string | null; span_id: string | null; detail: string }[]
	).map((o) => ({
		at: new Date(o.at).toISOString(),
		traceId: o.trace_id,
		spanId: o.span_id,
		...(JSON.parse(o.detail) as Attributes),
	}));

export const describe = (row: ErrorRow) => ({
	fingerprint: row.fingerprint,
	service: row.service,
	kind: row.kind,
	name: row.name,
	type: row.type,
	message: row.message,
	count: row.count,
	firstSeen: new Date(row.first_seen).toISOString(),
	lastSeen: new Date(row.last_seen).toISOString(),
	status: row.status,
	note: row.note,
	regression: row.regression === 1,
});

export const listErrors = (status: string) =>
	(
		db
			.prepare("SELECT * FROM errors WHERE ? = 'all' OR status = ? ORDER BY last_seen DESC LIMIT 500")
			.all(status, status) as ErrorRow[]
	).map(describe);

export const errorDetail = (fp: string) => {
	const row = getError.get(fp) as ErrorRow | undefined;
	return row && { ...describe(row), occurrences: occurrencesOf(fp, 20) };
};

const setStatus = db.prepare(
	"UPDATE errors SET status = ?, note = ?, changed_at = ?, pending_since = NULL, regression = 0 WHERE fingerprint = ?",
);
const statuses: Record<string, string> = { fixed: "fixed", ignore: "ignored", reopen: "open" };

/** `action` is fixed, ignore or reopen. Returns the group, or undefined when there is no such group or action. */
export const changeStatus = (fp: string, action: string, note: string | null) => {
	const status = statuses[action];
	if (!status || !getError.get(fp)) return undefined;
	setStatus.run(status, note, Date.now(), fp);
	return describe(getError.get(fp) as ErrorRow);
};

/** The spans of a trace and the log records written in it, without their attributes. */
const traceOutline = (traceId: string) => ({
	traceId,
	spans: (
		db
			.prepare(
				"SELECT name, span_id, parent_id, start, duration, status, status_message FROM spans WHERE trace_id = ? ORDER BY start",
			)
			.all(traceId) as {
			name: string;
			span_id: string;
			parent_id: string | null;
			start: number;
			duration: number;
			status: string;
			status_message: string;
		}[]
	).map((s) => ({
		name: s.name,
		spanId: s.span_id,
		parentSpanId: s.parent_id,
		start: new Date(s.start).toISOString(),
		durationMs: Math.round(s.duration * 10) / 10,
		status: s.status === "error" ? `ERROR ${s.status_message}`.trim() : undefined,
	})),
	logs: (
		db.prepare("SELECT time, severity, body, span_id FROM logs WHERE trace_id = ? ORDER BY time").all(traceId) as {
			time: number;
			severity: string;
			body: string;
			span_id: string | null;
		}[]
	).map((l) => ({ at: new Date(l.time).toISOString(), severity: l.severity, body: l.body, spanId: l.span_id })),
});

const due = db.prepare(
	"SELECT * FROM errors WHERE status = 'open' AND pending_since <= ? ORDER BY pending_since LIMIT 1",
);
const sent = db.prepare("UPDATE errors SET pending_since = NULL, reports = reports + 1 WHERE fingerprint = ?");
let sending = false;

const sendNext = async () => {
	if (!webhook || sending) return;
	const row = due.get(Date.now() - SETTLE_MS) as ErrorRow | undefined;
	if (!row) return;
	sending = true;
	try {
		const [latest] = occurrencesOf(row.fingerprint, 1);
		const trace = latest?.traceId ? traceOutline(latest.traceId) : undefined;
		const report = {
			id: `otel-error-${row.fingerprint}-${row.reports + 1}`,
			...describe(row),
			latest,
			trace: trace && {
				traceId: trace.traceId,
				spans: trace.spans.slice(0, 80),
				logs: trace.logs.slice(0, 40),
				truncated: trace.spans.length > 80 || trace.logs.length > 40,
			},
		};
		let body = JSON.stringify(report);
		if (body.length > 60_000) body = JSON.stringify({ ...report, trace: { ...report.trace, spans: [], logs: [] } });
		const res = await fetch(webhook, {
			method: "POST",
			headers: { "content-type": "application/json", "idempotency-key": report.id },
			body: body.slice(0, 64_000),
			signal: AbortSignal.timeout(20_000),
		});
		if (res.ok) sent.run(row.fingerprint);
		else console.error(`report ${report.id} failed: HTTP ${res.status}`);
	} catch (e) {
		console.error(`report for ${row.fingerprint} failed:`, e);
	} finally {
		sending = false;
	}
};

export const startReporting = () => setInterval(() => void sendNext(), SEND_EVERY_MS);
