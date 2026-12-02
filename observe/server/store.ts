import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LogRow, PointRow, SpanRow } from "./otlp.ts";

/**
 * Everything lives in one SQLite file, telemetry.sqlite in the data directory. AGENTS.md describes the tables for the
 * threads that query them; keep it in step with SCHEMA.
 */
export const dbPath = join(process.env.AMP_DEPLOYMENT_DATA_DIRECTORY ?? ".", "telemetry.sqlite");

const SCHEMA = `
CREATE TABLE IF NOT EXISTS spans (
	trace_id TEXT NOT NULL,
	span_id TEXT NOT NULL,
	parent_id TEXT,
	name TEXT NOT NULL,
	service TEXT NOT NULL,
	kind INTEGER NOT NULL,
	start REAL NOT NULL,
	duration REAL NOT NULL,
	status TEXT NOT NULL,
	status_message TEXT NOT NULL,
	attributes TEXT NOT NULL,
	events TEXT NOT NULL,
	scope TEXT NOT NULL,
	version TEXT NOT NULL,
	PRIMARY KEY (trace_id, span_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS spans_by_start ON spans (start);
CREATE INDEX IF NOT EXISTS spans_by_name ON spans (name, start);
CREATE INDEX IF NOT EXISTS spans_roots ON spans (start) WHERE parent_id IS NULL;
CREATE INDEX IF NOT EXISTS spans_errors ON spans (start) WHERE status = 'error';

CREATE TABLE IF NOT EXISTS logs (
	id INTEGER PRIMARY KEY,
	time REAL NOT NULL,
	severity_number INTEGER NOT NULL,
	severity TEXT NOT NULL,
	body TEXT NOT NULL,
	trace_id TEXT,
	span_id TEXT,
	service TEXT NOT NULL,
	scope TEXT NOT NULL,
	attributes TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS logs_by_time ON logs (time);
CREATE INDEX IF NOT EXISTS logs_by_trace ON logs (trace_id);
CREATE INDEX IF NOT EXISTS logs_by_severity ON logs (severity_number, time);

CREATE TABLE IF NOT EXISTS series (
	id INTEGER PRIMARY KEY,
	name TEXT NOT NULL,
	unit TEXT NOT NULL,
	kind TEXT NOT NULL,
	service TEXT NOT NULL,
	attributes TEXT NOT NULL,
	UNIQUE (name, service, attributes)
);
CREATE TABLE IF NOT EXISTS points (
	series_id INTEGER NOT NULL,
	time REAL NOT NULL,
	value REAL NOT NULL,
	count REAL,
	min REAL,
	max REAL,
	PRIMARY KEY (series_id, time)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS points_by_time ON points (time);
CREATE VIEW IF NOT EXISTS metrics AS
	SELECT p.time, s.name, s.unit, s.kind, s.service, s.attributes, p.value, p.count, p.min, p.max, s.id AS series_id
	FROM points p JOIN series s ON s.id = p.series_id;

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
`;

export const db = new DatabaseSync(dbPath);
db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
db.exec(SCHEMA);

/** Read-only, for SQL from the page and from q, so a query can never change the data. */
export const reader = new DatabaseSync(dbPath, { readOnly: true });

const json = (v: unknown) => JSON.stringify(v);

const insertSpan = db.prepare(
	`INSERT OR IGNORE INTO spans (trace_id, span_id, parent_id, name, service, kind, start, duration, status,
	status_message, attributes, events, scope, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const insertLog = db.prepare(
	`INSERT INTO logs (time, severity_number, severity, body, trace_id, span_id, service, scope, attributes)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
);
const upsertSeries = db.prepare(
	`INSERT INTO series (name, unit, kind, service, attributes) VALUES (?, ?, ?, ?, ?)
	ON CONFLICT (name, service, attributes) DO UPDATE SET unit = excluded.unit, kind = excluded.kind RETURNING id`,
);
const insertPoint = db.prepare(
	"INSERT OR REPLACE INTO points (series_id, time, value, count, min, max) VALUES (?, ?, ?, ?, ?, ?)",
);

export const transaction = <A>(body: () => A): A => {
	db.exec("BEGIN");
	try {
		const result = body();
		db.exec("COMMIT");
		return result;
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
};

/** The save functions run inside the caller's transaction. */
export const saveSpans = (rows: SpanRow[]) => {
	for (const s of rows)
		insertSpan.run(
			s.traceId,
			s.spanId,
			s.parentId,
			s.name,
			s.service,
			s.kind,
			s.start,
			s.duration,
			s.status,
			s.statusMessage,
			json(s.attributes),
			json(s.events),
			s.scope,
			s.version,
		);
};

export const saveLogs = (rows: LogRow[]) => {
	for (const l of rows)
		insertLog.run(
			l.time,
			l.severityNumber,
			l.severity,
			l.body,
			l.traceId,
			l.spanId,
			l.service,
			l.scope,
			json(l.attributes),
		);
};

export const savePoints = (rows: PointRow[]) => {
	for (const p of rows) {
		const { id } = upsertSeries.get(p.name, p.unit, p.kind, p.service, json(p.attributes)) as { id: number };
		insertPoint.run(id, p.time, p.value, p.count, p.min, p.max);
	}
};

const DAY = 86_400_000;
const days = (name: string, fallback: number) => Number(process.env[name] ?? fallback) * DAY;

/** Drops what is older than its retention: 30 days of spans and logs and 14 of metrics, unless the env says otherwise. */
export const prune = () => {
	const now = Date.now();
	db.prepare("DELETE FROM spans WHERE start < ?").run(now - days("SPAN_RETENTION_DAYS", 30));
	db.prepare("DELETE FROM logs WHERE time < ?").run(now - days("LOG_RETENTION_DAYS", 30));
	db.prepare("DELETE FROM points WHERE time < ?").run(now - days("METRIC_RETENTION_DAYS", 14));
	db.exec("DELETE FROM series WHERE NOT EXISTS (SELECT 1 FROM points WHERE series_id = series.id)");
	db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;");
};
