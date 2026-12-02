import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { logs, metric, metricNames, operation, overview, sql, trace, traces } from "./api.ts";
import { changeStatus, errorDetail, listErrors, recordErrors, startReporting } from "./errors.ts";
import { decodeLogs, decodeMetrics, decodeTraces } from "./otlp.ts";
import { prune, saveLogs, savePoints, saveSpans, transaction } from "./store.ts";

/**
 * Observe: stores the front desk's telemetry in SQLite and serves the page that shows it.
 * - PORT (the deployment's, behind the Box's private URL): the page and its /api.
 * - INGEST_PORT on 127.0.0.1: OTLP/HTTP JSON from the collector, which has already checked the front desk's token.
 */
const port = Number(process.env.PORT ?? 3002);
const ingestPort = Number(process.env.INGEST_PORT ?? 14318);
const page = join(import.meta.dirname, "..", "dist", "index.html");

const readBody = async (req: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const chunk of req) chunks.push(chunk as Buffer);
	return Buffer.concat(chunks).toString("utf8");
};
const send = (res: ServerResponse, status: number, value: unknown) => {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(value));
};

const ingest = async (req: IncomingMessage, res: ServerResponse) => {
	if (req.method !== "POST") return send(res, 405, { error: "POST OTLP JSON to /v1/traces, /v1/logs or /v1/metrics" });
	const body = JSON.parse(await readBody(req));
	transaction(() => {
		if (req.url === "/v1/traces") {
			const spans = decodeTraces(body);
			saveSpans(spans);
			recordErrors(spans, []);
		} else if (req.url === "/v1/logs") {
			const rows = decodeLogs(body);
			saveLogs(rows);
			recordErrors([], rows);
		} else if (req.url === "/v1/metrics") savePoints(decodeMetrics(body));
	});
	send(res, 200, {});
};

const HOUR = 3_600_000;
const durations: Record<string, number> = {
	"15m": HOUR / 4,
	"1h": HOUR,
	"6h": 6 * HOUR,
	"24h": 24 * HOUR,
	"7d": 168 * HOUR,
};

const api = async (req: IncomingMessage, res: ServerResponse) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	const p = url.searchParams;
	const since = durations[p.get("since") ?? "1h"] ?? (Number(p.get("since")) || HOUR);
	const [, , resource, id, action] = url.pathname.split("/").map(decodeURIComponent);
	if (req.method === "POST" && resource === "errors" && id && action) {
		const raw = await readBody(req);
		const note = raw ? String((JSON.parse(raw) as { note?: unknown }).note ?? "") || null : null;
		const changed = changeStatus(id, action, note);
		return changed ? send(res, 200, changed) : send(res, 404, { error: "no such error or action" });
	}
	if (req.method === "POST" && resource === "sql") {
		const { query } = JSON.parse(await readBody(req)) as { query: string };
		try {
			return send(res, 200, sql(query, since));
		} catch (e) {
			return send(res, 400, { error: e instanceof Error ? e.message : String(e) });
		}
	}
	if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
	switch (resource) {
		case "overview":
			return send(res, 200, overview(since));
		case "traces":
			return id
				? send(res, 200, trace(id))
				: send(res, 200, traces(since, p.get("q") ?? "", p.get("errors") === "1", Number(p.get("min") ?? 0)));
		case "logs":
			return send(
				res,
				200,
				logs(since, Number(p.get("severity") ?? 0), p.get("q") ?? "", Number(p.get("before") ?? 0)),
			);
		case "operations":
			return id ? send(res, 200, operation(id, since)) : send(res, 404, { error: "name an operation" });
		case "errors":
			if (!id) return send(res, 200, listErrors(p.get("status") ?? "open"));
			return send(res, 200, errorDetail(id) ?? null);
		case "metrics":
			return id ? send(res, 200, metric(id, since)) : send(res, 200, metricNames());
		default:
			return send(res, 404, { error: "not found" });
	}
};

const handle =
	(routes: (req: IncomingMessage, res: ServerResponse) => Promise<void>) =>
	(req: IncomingMessage, res: ServerResponse) =>
		routes(req, res).catch((e: unknown) => {
			console.error(`${req.method} ${req.url} failed:`, e);
			if (!res.headersSent) send(res, 500, { error: String(e) });
		});

createServer(
	handle(async (req, res) => {
		if (req.url?.startsWith("/api/")) return api(req, res);
		if (req.url === "/healthz") return send(res, 200, { ok: true });
		res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
		res.end(readFileSync(page));
	}),
).listen(port, "0.0.0.0", () => console.log(`observe listening on :${port}`));

createServer(handle(ingest)).listen(ingestPort, "127.0.0.1", () =>
	console.log(`OTLP ingest listening on 127.0.0.1:${ingestPort}`),
);

startReporting();
prune();
setInterval(prune, 3_600_000);
