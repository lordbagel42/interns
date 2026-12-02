import { createHash } from "node:crypto";
import { createReadStream, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";

/**
 * The collector's error desk. The collector sends it every failed span and every ERROR or worse log record as OTLP JSON.
 * It groups them by fingerprint in errors.sqlite, and when a group is new, or comes back after it was marked fixed, it
 * posts the group with a sample and its trace to ERROR_WEBHOOK_URL. It listens on 127.0.0.1 only; AGENTS.md lists the
 * API that the thread fixing errors calls through `amp boxes exec`.
 */
const port = Number(process.env.ERRORS_PORT ?? 14318);
const dataDir = process.env.AMP_DEPLOYMENT_DATA_DIRECTORY ?? ".";
const otelDir = join(dataDir, "otel");
const webhook = process.env.ERROR_WEBHOOK_URL;
/** A group is reported this long after it first shows up, so the rest of its trace has reached the files. */
const SETTLE_MS = 60_000;
/** At most one report this often: Amp's webhooks take 10 events a minute. */
const SEND_EVERY_MS = 10_000;
const KEEP_OCCURRENCES = 50;

const db = new DatabaseSync(join(dataDir, "errors.sqlite"));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS errors (
	fingerprint TEXT PRIMARY KEY,
	service TEXT NOT NULL,
	kind TEXT NOT NULL,
	name TEXT NOT NULL,
	type TEXT NOT NULL,
	message TEXT NOT NULL,
	first_seen INTEGER NOT NULL,
	last_seen INTEGER NOT NULL,
	count INTEGER NOT NULL,
	status TEXT NOT NULL DEFAULT 'open',
	note TEXT,
	changed_at INTEGER,
	pending_since INTEGER,
	regression INTEGER NOT NULL DEFAULT 0,
	reports INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS occurrences (
	id INTEGER PRIMARY KEY,
	fingerprint TEXT NOT NULL,
	at INTEGER NOT NULL,
	trace_id TEXT,
	span_id TEXT,
	detail TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS occurrences_by_error ON occurrences (fingerprint, at);
`);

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
type Attributes = Record<string, unknown>;

const anyValue = (v: AnyValue | undefined): unknown => {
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
const attributesOf = (list: KeyValue[] | undefined): Attributes =>
	Object.fromEntries((list ?? []).map((kv) => [kv.key, anyValue(kv.value)]));
const text = (v: unknown): string =>
	v === null || v === undefined ? "" : typeof v === "string" ? v : JSON.stringify(v);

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
		.update(
			// A failed Effect span's parents fail with the same error, so a span's own name only counts when it says nothing else.
			[o.service, o.kind, o.type, o.message ? normalize(o.message) : o.name].join("\u0000"),
		)
		.digest("hex")
		.slice(0, 16);

const nanos = (v: string | number | undefined) => Math.floor(Number(v ?? 0) / 1e6) || Date.now();

type Span = {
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
};
type LogRecord = {
	timeUnixNano?: string;
	observedTimeUnixNano?: string;
	severityNumber?: number;
	severityText?: string;
	body?: AnyValue;
	attributes?: KeyValue[];
	traceId?: string;
	spanId?: string;
};
type Resource = { resource?: { attributes?: KeyValue[] } };
type Traces = { resourceSpans?: (Resource & { scopeSpans?: { scope?: { name?: string }; spans?: Span[] }[] })[] };
type Logs = { resourceLogs?: (Resource & { scopeLogs?: { scope?: { name?: string }; logRecords?: LogRecord[] }[] })[] };

const fromSpans = (body: Traces): Occurrence[] =>
	(body.resourceSpans ?? []).flatMap((rs) => {
		const resource = attributesOf(rs.resource?.attributes);
		return (rs.scopeSpans ?? []).flatMap((ss) =>
			(ss.spans ?? [])
				.filter((s) => s.status?.code === 2)
				.map((s): Occurrence => {
					const attributes = attributesOf(s.attributes);
					const exception = attributesOf(s.events?.find((e) => e.name === "exception")?.attributes);
					return {
						service: text(resource["service.name"]) || "unknown",
						kind: "span",
						// An HTTP span fails without a message; its host and status code tell its failures apart.
						name: [s.name, attributes["server.address"], attributes["http.response.status_code"]]
							.filter((part) => part !== undefined && part !== null && part !== "")
							.join(" "),
						type: text(exception["exception.type"]),
						message: text(exception["exception.message"]) || s.status?.message || "",
						at: nanos(s.endTimeUnixNano),
						traceId: s.traceId || undefined,
						spanId: s.spanId || undefined,
						detail: {
							scope: ss.scope?.name,
							span: s.name,
							status: s.status?.message,
							durationMs: (Number(s.endTimeUnixNano ?? 0) - Number(s.startTimeUnixNano ?? 0)) / 1e6,
							attributes,
							stacktrace: exception["exception.stacktrace"],
							resource,
						},
					};
				}),
		);
	});

const fromLogs = (body: Logs): Occurrence[] =>
	(body.resourceLogs ?? []).flatMap((rl) => {
		const resource = attributesOf(rl.resource?.attributes);
		return (rl.scopeLogs ?? []).flatMap((sl) =>
			(sl.logRecords ?? [])
				.filter((r) => (r.severityNumber ?? 0) >= 17)
				.map((r): Occurrence => {
					const attributes = attributesOf(r.attributes);
					const value = anyValue(r.body);
					const body = Array.isArray(value) ? value.map(text).join(" ") : text(value);
					const exception = text(attributes["exception.message"]);
					return {
						service: text(resource["service.name"]) || "unknown",
						kind: "log",
						name: r.severityText ?? "ERROR",
						type: text(attributes["exception.type"]),
						// The log line names what failed; the exception says how. Both make the group.
						message: exception && !body.includes(exception) ? `${body} | ${exception}` : body,
						at: nanos(r.timeUnixNano || r.observedTimeUnixNano),
						traceId: r.traceId || text(attributes.traceId) || undefined,
						spanId: r.spanId || text(attributes.spanId) || undefined,
						detail: {
							scope: sl.scope?.name,
							severity: r.severityText,
							body,
							attributes,
							stacktrace: attributes["exception.stacktrace"],
							resource,
						},
					};
				}),
		);
	});

type ErrorRow = {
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

const ingest = (path: string, body: unknown) => {
	const found = path === "/v1/traces" ? fromSpans(body as Traces) : fromLogs(body as Logs);
	db.exec("BEGIN");
	try {
		for (const o of found) record(o);
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
	return found.length;
};

/** Every file the collector wrote for a signal, newest first: the live file, then its rotated backups. */
const files = (signal: "traces" | "logs") => {
	try {
		return readdirSync(otelDir)
			.filter((f) => f.startsWith(`${signal}`) && f.endsWith(".jsonl"))
			.map((f) => join(otelDir, f))
			.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
	} catch {
		return [];
	}
};

/**
 * The spans of one trace and the log records written in it, from the collector's files. Rotated files go back two
 * weeks; `maxFiles` bounds how far back to read, newest first.
 */
const traceOf = async (traceId: string, maxFiles = 3) => {
	const spans: Attributes[] = [];
	const logs: Attributes[] = [];
	for (const signal of ["traces", "logs"] as const) {
		for (const file of files(signal).slice(0, maxFiles)) {
			const lines = createInterface({ input: createReadStream(file), crlfDelay: Number.POSITIVE_INFINITY });
			for await (const line of lines) {
				if (!line.includes(traceId)) continue;
				const batch = JSON.parse(line) as Traces & Logs;
				for (const rs of batch.resourceSpans ?? [])
					for (const ss of rs.scopeSpans ?? [])
						for (const s of ss.spans ?? [])
							if (s.traceId === traceId)
								spans.push({
									name: s.name,
									spanId: s.spanId,
									parentSpanId: s.parentSpanId,
									start: new Date(nanos(s.startTimeUnixNano)).toISOString(),
									durationMs: (Number(s.endTimeUnixNano ?? 0) - Number(s.startTimeUnixNano ?? 0)) / 1e6,
									status: s.status?.code === 2 ? `ERROR ${s.status.message ?? ""}`.trim() : undefined,
									attributes: attributesOf(s.attributes),
									events: s.events?.map((e) => ({ name: e.name, ...attributesOf(e.attributes) })),
								});
				for (const rl of batch.resourceLogs ?? [])
					for (const sl of rl.scopeLogs ?? [])
						for (const r of sl.logRecords ?? [])
							if (r.traceId === traceId)
								logs.push({
									at: new Date(nanos(r.timeUnixNano || r.observedTimeUnixNano)).toISOString(),
									severity: r.severityText,
									body: anyValue(r.body),
									spanId: r.spanId,
								});
			}
		}
	}
	spans.sort((a, b) => String(a.start).localeCompare(String(b.start)));
	return { traceId, spans, logs };
};

const occurrencesOf = (fp: string, limit: number) =>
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

const describe = (row: ErrorRow) => ({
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

/** The report a new or returning group sends: the group, its latest occurrence, and that occurrence's trace, trimmed. */
const reportOf = async (row: ErrorRow) => {
	const [latest] = occurrencesOf(row.fingerprint, 1);
	const trace = latest?.traceId ? await traceOf(latest.traceId) : undefined;
	return {
		id: `otel-error-${row.fingerprint}-${row.reports + 1}`,
		...describe(row),
		latest,
		trace: trace && {
			traceId: trace.traceId,
			spans: trace.spans.slice(0, 80).map((s) => ({ ...s, attributes: undefined, events: undefined })),
			logs: trace.logs.slice(0, 40),
			truncated: trace.spans.length > 80 || trace.logs.length > 40,
		},
	};
};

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
		const report = await reportOf(row);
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
setInterval(() => void sendNext(), SEND_EVERY_MS);

const readBody = async (req: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
};
const json = (res: ServerResponse, status: number, value: unknown) => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(value, null, 1));
};

const setStatus = db.prepare(
	"UPDATE errors SET status = ?, note = ?, changed_at = ?, pending_since = NULL, regression = 0 WHERE fingerprint = ?",
);

const routes = async (req: IncomingMessage, res: ServerResponse) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	const parts = url.pathname.split("/").filter(Boolean);
	if (req.method === "POST" && (url.pathname === "/v1/traces" || url.pathname === "/v1/logs")) {
		ingest(url.pathname, JSON.parse(await readBody(req)));
		return json(res, 200, {});
	}
	if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true });
	if (req.method === "GET" && url.pathname === "/errors") {
		const status = url.searchParams.get("status") ?? "open";
		const rows = db
			.prepare("SELECT * FROM errors WHERE ? = 'all' OR status = ? ORDER BY last_seen DESC LIMIT 200")
			.all(status, status) as ErrorRow[];
		return json(res, 200, rows.map(describe));
	}
	if (parts[0] === "errors" && parts[1]) {
		const row = getError.get(parts[1]) as ErrorRow | undefined;
		if (!row) return json(res, 404, { error: "no such error" });
		if (req.method === "GET" && parts.length === 2)
			return json(res, 200, { ...describe(row), occurrences: occurrencesOf(row.fingerprint, 10) });
		const status = { fixed: "fixed", ignore: "ignored", reopen: "open" }[parts[2] ?? ""];
		if (req.method === "POST" && status) {
			const raw = await readBody(req);
			const note = raw ? text((JSON.parse(raw) as { note?: unknown }).note) : null;
			setStatus.run(status, note, Date.now(), row.fingerprint);
			return json(res, 200, describe(getError.get(row.fingerprint) as ErrorRow));
		}
	}
	if (req.method === "GET" && parts[0] === "traces" && parts[1]) return json(res, 200, await traceOf(parts[1], 40));
	return json(res, 404, { error: "not found" });
};

createServer((req, res) => {
	routes(req, res).catch((e: unknown) => {
		console.error(`${req.method} ${req.url} failed:`, e);
		if (!res.headersSent) json(res, 500, { error: String(e) });
	});
}).listen(port, "127.0.0.1", () => console.log(`errors listening on 127.0.0.1:${port}`));
