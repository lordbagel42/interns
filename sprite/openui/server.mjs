#!/usr/bin/env node
// Serves the intern's OpenUI dashboards at the desk's public URL. /sales renders $SITE/sales.openui (/ renders
// index.openui), and each Query("name", args) in a dashboard calls the export `name` of $SITE/tools.mjs. Edits to
// either show up without a restart. No dependencies, so it runs on any Node.
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SITE = process.env.SITE ?? "/home/sprite/site";
const PORT = Number(process.env.PORT ?? 8080);
const page = new URL("./index.html", import.meta.url);

const json = (res, status, body) => {
	res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
	res.end(JSON.stringify(body));
};

const body = async (req) => {
	let text = "";
	for await (const chunk of req) text += chunk;
	return text ? JSON.parse(text) : {};
};

/** The tools module as it is on disk now; a changed file is imported again. */
const tools = async () => {
	const file = join(SITE, "tools.mjs");
	const { mtimeMs } = await stat(file);
	return import(`${pathToFileURL(file).href}?v=${mtimeMs}`);
};

createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://desk");
	try {
		if (url.pathname === "/_openui/program") {
			const name = url.searchParams.get("page") ?? "index";
			if (!/^[\w-]+$/.test(name)) return json(res, 400, { error: "bad page name" });
			const source = await readFile(join(SITE, `${name}.openui`), "utf8").catch(() => undefined);
			if (source === undefined) return json(res, 404, { error: `${join(SITE, name)}.openui does not exist yet` });
			return json(res, 200, { source });
		}
		const tool = /^\/_openui\/tools\/([\w-]+)$/.exec(url.pathname)?.[1];
		if (tool && req.method === "POST") {
			const args = await body(req);
			const fn = (await tools().catch(() => ({})))[tool];
			if (typeof fn !== "function") return json(res, 404, { error: `tools.mjs has no export named ${tool}` });
			return json(res, 200, { result: (await fn(args)) ?? null });
		}
		if (req.method !== "GET") return json(res, 405, { error: "method not allowed" });
		res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
		res.end(await readFile(page));
	} catch (e) {
		console.error(req.method, url.pathname, e);
		json(res, 500, { error: String(e instanceof Error ? e.message : e) });
	}
}).listen(PORT, () => console.log(`OpenUI site on :${PORT}, serving ${SITE}`));
