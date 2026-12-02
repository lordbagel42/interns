/**
 * q: the command line for the front desk's telemetry in OpenObserve and for the collector's error desk. It runs in the
 * observe deployment, where it has OpenObserve's credentials:
 *
 *   amp boxes exec raygen/toolbox --deployment observe --as-app -- node q.ts <command> ...
 *
 * `node q.ts help` lists the commands.
 */
const HELP = `q: query the front desk's telemetry (OpenObserve SQL) and its error groups.

  traces "<SQL>"     spans, FROM default. Columns: operation_name, service_name, duration (µs), start_time,
                     span_status (OK, ERROR, UNSET), status_message, trace_id, span_id, reference_parent_span_id,
                     and every span attribute with . and - turned into _ (llm_model, tool_name, url_full, ...)
  logs "<SQL>"       log records, FROM default. Columns: body, severity (Info, Warning, Error, Fatal),
                     severity_number, trace_id, span_id, service_name, exception_type, exception_message, ...
  metrics "<SQL>"    one stream per metric, such as FROM "process_cpu_utilization" or "nodejs_eventloop_utilization".
                     Columns: value, _timestamp, plus the metric's attributes
  trace <trace_id>   one trace as a waterfall: each span's start offset, duration and status, with its logs
  streams [type]     the streams there are, with their sizes
  schema <type> [stream]   a stream's columns

  errors [open|fixed|ignored|all]   the error desk's groups (default open)
  error <fingerprint>               one group with its latest occurrences
  fixed <fingerprint> "<note>"      mark it fixed (say which commit); a recurrence is reported as a regression
  ignore <fingerprint> "<note>"     mark it expected; it is counted and never reported again
  reopen <fingerprint>

Options for SQL and trace: --since 1h (the default; 30m, 6h, 7d, ...), --until <ISO time>, --size 100,
--all (keep resource columns such as service_process_*), --raw (OpenObserve's whole answer).
_timestamp is in microseconds. Always ORDER BY and LIMIT; for counts use GROUP BY, as in
  logs "SELECT severity, count(*) AS n FROM default GROUP BY severity ORDER BY n DESC"
  traces "SELECT operation_name, count(*) AS n, avg(duration)/1000 AS avg_ms, max(duration)/1000 AS max_ms FROM default GROUP BY operation_name ORDER BY n DESC LIMIT 30"
`;

const o2 = `http://127.0.0.1:${process.env.PORT ?? 5080}/api/default`;
const auth = `Basic ${Buffer.from(`${process.env.ZO_ROOT_USER_EMAIL}:${process.env.ZO_ROOT_USER_PASSWORD}`).toString("base64")}`;
const errorsDesk = `http://127.0.0.1:${process.env.ERRORS_PORT ?? 14318}`;

const [command = "help", ...rest] = process.argv.slice(2);
const flags = new Map<string, string>();
const args: string[] = [];
for (let i = 0; i < rest.length; i++) {
	const a = rest[i];
	if (a === "--all" || a === "--raw") flags.set(a.slice(2), "true");
	else if (a.startsWith("--")) flags.set(a.slice(2), rest[++i] ?? "");
	else args.push(a);
}

const units: Record<string, number> = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 };
const micros = (ms: number) => Math.round(ms * 1000);
const since = (text: string) => {
	const m = /^(\d+(?:\.\d+)?)([smhdw])$/.exec(text);
	if (!m) throw new Error(`--since takes a duration such as 30m, 6h or 7d, not ${text}`);
	return Date.now() - Number(m[1]) * units[m[2]] * 1000;
};
const range = (defaultSince = "1h") => {
	const end = flags.has("until") ? Date.parse(flags.get("until") as string) : Date.now();
	return { start_time: micros(since(flags.get("since") ?? defaultSince)), end_time: micros(end) + 60_000_000 };
};

const call = async (url: string, init: RequestInit = {}) => {
	const res = await fetch(url, {
		...init,
		headers: { authorization: auth, "content-type": "application/json", ...init.headers },
		signal: AbortSignal.timeout(50_000),
	});
	const body = await res.text();
	if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 2000)}`);
	return JSON.parse(body) as Record<string, unknown>;
};

type Hit = Record<string, unknown>;
const search = async (type: string, sql: string, size: number, time = range()) =>
	(await call(`${o2}/_search?type=${type}`, {
		method: "POST",
		body: JSON.stringify({ query: { sql, size, ...time } }),
	})) as {
		hits: Hit[];
		total: number;
		took: number;
	};

/** Resource columns repeat on every row; they hide what the row says. */
const noise =
	/^(_o2_ingest_ts|__hash__|flags?|dropped_attributes_count|links|events|traceid|spanid|effect_fiberid|instrumentation_library_version|service_service_version|(service_)?(host|os|process|telemetry|service_instance)_.*)$/;
const iso = (us: unknown) => (typeof us === "number" ? new Date(us / 1000).toISOString() : us);
const tidy = (hit: Hit): Hit =>
	Object.fromEntries(
		Object.entries(hit)
			.filter(([k, v]) => flags.has("all") || (!noise.test(k) && v !== "" && v !== null && v !== "[]"))
			.map(([k, v]) => [k, k === "_timestamp" ? iso(v) : v]),
	);
const print = (rows: unknown[]) => {
	for (const row of rows) console.log(JSON.stringify(row));
};

const sql = async (type: string) => {
	const query = args[0];
	if (!query) throw new Error(`${type} takes a SQL query; see node q.ts help`);
	const result = await search(type, query, Number(flags.get("size") ?? 100));
	if (flags.has("raw")) return console.log(JSON.stringify(result, null, 1));
	print(result.hits.map(tidy));
	console.error(`${result.hits.length} of ${result.total} rows in ${result.took} ms`);
};

/** A trace as a waterfall: spans indented under their parents, each with its offset from the trace's start. */
const trace = async (id: string) => {
	if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("trace takes a 32-character hex trace id");
	const time = range("7d");
	const [{ hits: spans }, { hits: logs }] = await Promise.all([
		search("traces", `SELECT * FROM default WHERE trace_id = '${id}' ORDER BY start_time`, 2000, time),
		search("logs", `SELECT * FROM default WHERE trace_id = '${id}' ORDER BY _timestamp`, 1000, time),
	]);
	if (spans.length === 0 && logs.length === 0)
		return console.log(`no spans or logs for ${id} in that time; try --since 30d`);
	const t0 = Math.min(...spans.map((s) => Number(s.start_time) / 1e6), ...logs.map((l) => Number(l._timestamp) / 1e3));
	const children = new Map<string, Hit[]>();
	const ids = new Set(spans.map((s) => s.span_id));
	for (const s of spans) {
		const parent = ids.has(s.reference_parent_span_id) ? String(s.reference_parent_span_id) : "";
		children.set(parent, [...(children.get(parent) ?? []), s]);
	}
	const logsOf = (span: unknown) => logs.filter((l) => l.span_id === span);
	const attributes = (s: Hit) =>
		Object.entries(tidy(s))
			.filter(
				([k]) =>
					!/^(_timestamp|start_time|end_time|duration|operation_name|service_name|span_id|trace_id|reference_.*|span_kind|span_status|status_code|status_message)$/.test(
						k,
					),
			)
			.map(([k, v]) => `${k}=${typeof v === "string" ? v.replace(/\s+/g, " ").slice(0, 120) : v}`)
			.join(" ");
	const walk = (parent: string, depth: number) => {
		for (const s of children.get(parent) ?? []) {
			const at = (Number(s.start_time) / 1e6 - t0).toFixed(1);
			const status = s.span_status === "ERROR" ? ` ERROR ${s.status_message ?? ""}` : "";
			console.log(
				`${"  ".repeat(depth)}+${at}ms ${(Number(s.duration) / 1000).toFixed(1)}ms ${s.operation_name}${status}  ${attributes(s)}`,
			);
			for (const l of logsOf(s.span_id))
				console.log(
					`${"  ".repeat(depth + 1)}· +${(Number(l._timestamp) / 1e3 - t0).toFixed(1)}ms ${l.severity}: ${String(l.body).slice(0, 400)}`,
				);
			walk(String(s.span_id), depth + 1);
		}
	};
	console.log(`trace ${id}, ${spans.length} spans, ${logs.length} logs, starting ${new Date(t0).toISOString()}`);
	walk("", 0);
	const loose = logs.filter((l) => !ids.has(l.span_id));
	for (const l of loose)
		console.log(`· +${(Number(l._timestamp) / 1e3 - t0).toFixed(1)}ms ${l.severity}: ${String(l.body).slice(0, 400)}`);
};

const streams = async (type?: string) => {
	const { list } = (await call(`${o2}/streams${type ? `?type=${type}` : ""}`)) as {
		list: { name: string; stream_type: string; stats: { doc_num: number; storage_size: number } }[];
	};
	for (const s of list)
		console.log(`${s.stream_type}\t${s.name}\t${s.stats.doc_num} rows\t${s.stats.storage_size.toFixed(1)} MB`);
};

const schema = async (type: string, stream = "default") => {
	const { schema } = (await call(`${o2}/streams/${encodeURIComponent(stream)}/schema?type=${type}`)) as {
		schema: { name: string; type: string }[];
	};
	for (const f of schema) console.log(`${f.name}\t${f.type}`);
};

const desk = async (path: string, body?: unknown) => {
	const res = await fetch(`${errorsDesk}${path}`, {
		method: body === undefined ? "GET" : "POST",
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(50_000),
	});
	console.log(await res.text());
};

const main = async () => {
	const fp = args[0] ?? "";
	switch (command) {
		case "traces":
		case "logs":
		case "metrics":
			return sql(command);
		case "trace":
			return trace(fp);
		case "streams":
			return streams(args[0]);
		case "schema":
			return schema(args[0] ?? "traces", args[1]);
		case "errors":
			return desk(`/errors?status=${args[0] ?? "open"}`);
		case "error":
			return desk(`/errors/${fp}`);
		case "fixed":
		case "ignore":
			return desk(`/errors/${fp}/${command}`, { note: args[1] ?? "" });
		case "reopen":
			return desk(`/errors/${fp}/reopen`, {});
		default:
			console.log(HELP);
	}
};

main().catch((e: unknown) => {
	console.error(e instanceof Error ? e.message : e);
	process.exit(1);
});
