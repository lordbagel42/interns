import { operation, overview, sql, trace } from "./server/api.ts";
import { changeStatus, errorDetail, listErrors } from "./server/errors.ts";

const HELP = `q: query the front desk's telemetry. It is SQLite; AGENTS.md lists the tables.

  sql "<SQL>"            read-only SQL. :since (now minus --since) and :now are bound when used, in ms.
  ops                    every operation in --since: count, errors, p50/p95/p99/max ms, by total time
  op "<span name>"       one operation: latency stats, its slowest and its failed spans
  trace <trace_id>       one trace as a waterfall, with the logs written in each span
  errors [open|fixed|ignored|all]   error groups (default open)
  error <fingerprint>               one group with its latest occurrences and stack traces
  fixed <fingerprint> "<note>"      mark it fixed (say which commit); a recurrence is reported as a regression
  ignore <fingerprint> "<note>"     mark it expected; counted but never reported again
  reopen <fingerprint>

  --since 1h (default; 30m, 6h, 2d...)   --size 200 (rows printed by sql)
Times in the tables are ms since the epoch; sql prints columns named start, time, at, first_seen or last_seen as ISO.

  q sql "SELECT name, count(*) n, avg(duration) avg_ms FROM spans WHERE start > :since GROUP BY name ORDER BY n DESC LIMIT 20"
  q sql "SELECT time, severity, body, trace_id FROM logs WHERE severity_number >= 13 AND time > :since ORDER BY time DESC LIMIT 50" --since 1d
  q sql "SELECT name, attributes->>'$.\\"tool.name\\"' tool, duration FROM spans WHERE name LIKE 'tool.%' ORDER BY start DESC LIMIT 20"
  q sql "SELECT time, sum(value) FROM metrics WHERE name = 'process.memory.usage' AND time > :since GROUP BY time ORDER BY time"
`;

const [command = "help", ...rest] = process.argv.slice(2);
const flags = new Map<string, string>();
const args: string[] = [];
for (let i = 0; i < rest.length; i++) {
	if (rest[i].startsWith("--")) flags.set(rest[i].slice(2), rest[++i] ?? "");
	else args.push(rest[i]);
}

const units: Record<string, number> = { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 };
const sinceText = flags.get("since") ?? "1h";
const match = /^(\d+(?:\.\d+)?)([smhdw])$/.exec(sinceText);
if (!match) {
	console.error(`--since takes a duration such as 30m, 6h or 7d, not ${sinceText}`);
	process.exit(1);
}
const since = Number(match[1]) * units[match[2]];

const timeColumns = new Set(["start", "time", "at", "first_seen", "last_seen", "changed_at"]);
const iso = (row: Record<string, unknown>) =>
	Object.fromEntries(
		Object.entries(row).map(([k, v]) => [
			k,
			timeColumns.has(k) && typeof v === "number" && v > 1e12 ? new Date(v).toISOString() : v,
		]),
	);
const print = (value: unknown) => console.log(JSON.stringify(value, null, 1));
const round = (n: number) => Math.round(n * 10) / 10;

const waterfall = (id: string) => {
	const { spans, logs } = trace(id);
	if (spans.length === 0 && logs.length === 0) return console.log(`no spans or logs for trace ${id}`);
	const t0 = Math.min(...spans.map((s) => s.start), ...logs.map((l) => l.time));
	const ids = new Set(spans.map((s) => s.span_id));
	const children = new Map<string, typeof spans>();
	for (const s of spans) {
		const parent = s.parent_id && ids.has(s.parent_id) ? s.parent_id : "";
		children.set(parent, [...(children.get(parent) ?? []), s]);
	}
	const line = (v: unknown) => String(v).replace(/\s+/g, " ");
	const walk = (parent: string, depth: number) => {
		for (const s of children.get(parent) ?? []) {
			const pad = "  ".repeat(depth);
			const attrs = Object.entries(s.attributes)
				.map(([k, v]) => `${k}=${line(typeof v === "string" ? v : JSON.stringify(v)).slice(0, 120)}`)
				.join(" ");
			const failed = s.status === "error" ? ` ERROR ${line(s.status_message)}` : "";
			console.log(`${pad}+${round(s.start - t0)}ms ${round(s.duration)}ms ${s.name}${failed}  ${attrs}`);
			for (const e of s.events)
				if (e.name === "exception")
					console.log(`${pad}  ! ${line(e.attributes["exception.type"])}: ${line(e.attributes["exception.message"])}`);
			for (const l of logs.filter((l) => l.span_id === s.span_id))
				console.log(`${pad}  · +${round(l.time - t0)}ms ${l.severity}: ${line(l.body).slice(0, 400)}`);
			walk(s.span_id, depth + 1);
		}
	};
	console.log(`trace ${id}: ${spans.length} spans, ${logs.length} logs, from ${new Date(t0).toISOString()}`);
	walk("", 0);
	for (const l of logs.filter((l) => !l.span_id || !ids.has(l.span_id)))
		console.log(`· +${round(l.time - t0)}ms ${l.severity}: ${line(l.body).slice(0, 400)}`);
};

const main = () => {
	const [a, b] = args;
	switch (command) {
		case "sql": {
			if (!a) throw new Error('sql takes a query, as in q sql "SELECT count(*) FROM spans"');
			const { rows, truncated } = sql(a, since);
			const size = Number(flags.get("size") ?? 200);
			for (const row of rows.slice(0, size)) console.log(JSON.stringify(iso(row)));
			console.error(`${Math.min(rows.length, size)} of ${rows.length}${truncated ? "+" : ""} rows`);
			return;
		}
		case "ops":
			for (const op of overview(since).operations)
				console.log(
					JSON.stringify({
						name: op.name,
						count: op.count,
						errors: op.errors,
						p50: round(op.p50),
						p95: round(op.p95),
						p99: round(op.p99),
						max: round(op.max),
						totalMs: Math.round(op.total),
					}),
				);
			return;
		case "op": {
			if (!a) throw new Error('op takes a span name, as in q op "Hr.shift"');
			const { buckets: _, histogram: __, ...rest } = operation(a, since);
			return print({
				...rest,
				slowest: rest.slowest.map((s) => iso(s)),
				failed: rest.failed.map((s) => iso(s)),
			});
		}
		case "trace":
			if (!a) throw new Error("trace takes a trace id");
			return waterfall(a);
		case "errors":
			return print(listErrors(a ?? "open"));
		case "error":
			return print(errorDetail(a ?? "") ?? `no error group ${a}`);
		case "fixed":
		case "ignore":
		case "reopen":
			return print(changeStatus(a ?? "", command, b ?? null) ?? `no error group ${a}`);
		default:
			console.log(HELP);
	}
};

try {
	main();
} catch (e) {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
}
