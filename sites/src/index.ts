/**
 * Interns' permanent pages. A desk's own URL dies when the desk goes to the next intern, so an intern publishes what
 * should stay here instead: intern-sites.raygen.dev/<name>/, public, served from R2.
 * - Publishing: desks call /k/<key>/… through a Sprites Custom API connector, which adds GATEWAY_TOKEN. The key is
 *   <intern number>.<signature> (an HMAC with SITES_SECRET, which only the front desk and this Worker know), so a
 *   site belongs to the intern who first published it, and only they can update or retire it.
 * - Storage: meta/<name>.json says who owns a site and which version is live; its files are files/<name>/<version>/….
 *   A publish uploads a new version, then switches the live one, so visitors never see half a site.
 */
interface Env {
	BUCKET: R2Bucket;
	GATEWAY_TOKEN: string;
	SITES_SECRET: string;
}

type Meta = {
	name: string;
	owner: string;
	title: string;
	version: string;
	files: Array<string>;
	bytes: number;
	spa: boolean;
	published_at: number;
	created_at: number;
};

const MAX_FILE = 25 * 1024 * 1024;
const MAX_SITE = 100 * 1024 * 1024;
const MAX_FILES = 2000;
/** Paths the Worker itself uses, so no site can take them. */
const RESERVED = new Set(["k", "api", "admin", "assets", "static", "favicon.ico", "robots.txt"]);
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const VERSION = /^[a-z0-9]{6,40}$/;

const TYPES: Record<string, string> = {
	html: "text/html; charset=utf-8",
	htm: "text/html; charset=utf-8",
	css: "text/css; charset=utf-8",
	js: "text/javascript; charset=utf-8",
	mjs: "text/javascript; charset=utf-8",
	json: "application/json",
	map: "application/json",
	txt: "text/plain; charset=utf-8",
	md: "text/markdown; charset=utf-8",
	csv: "text/csv; charset=utf-8",
	xml: "application/xml",
	svg: "image/svg+xml",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	avif: "image/avif",
	ico: "image/x-icon",
	woff: "font/woff",
	woff2: "font/woff2",
	ttf: "font/ttf",
	otf: "font/otf",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	ogg: "audio/ogg",
	mp4: "video/mp4",
	webm: "video/webm",
	pdf: "application/pdf",
	wasm: "application/wasm",
	glb: "model/gltf-binary",
	gltf: "model/gltf+json",
	obj: "text/plain; charset=utf-8",
	stl: "model/stl",
};
const typeOf = (path: string) => TYPES[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

const json = (body: unknown, status = 200) => Response.json(body, { status });
const fail = (status: number, error: string) => json({ error }, status);
const escapeHtml = (s: string) =>
	s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
/** The signature in a site key; the front desk computes the same one (src/mailroom.ts). */
const sign = async (secret: string, owner: string) => {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`site:${owner}`))).slice(0, 24);
};
const same = (a: string, b: string) => {
	const x = new TextEncoder().encode(a);
	const y = new TextEncoder().encode(b);
	return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
};
const bearer = (req: Request, secret: string) =>
	secret.length >= 32 && same(req.headers.get("authorization") ?? "", `Bearer ${secret}`);

/** A file path inside a site: no "..", no leading slash, no empty or hidden parts. */
const cleanPath = (raw: string) => {
	let path: string;
	try {
		path = decodeURIComponent(raw);
	} catch {
		return undefined;
	}
	const parts = path.split("/");
	return parts.every((p) => p !== "" && p !== "." && p !== ".." && !p.includes("\\")) && path.length <= 512
		? path
		: undefined;
};

const metaOf = async (env: Env, name: string) => {
	const obj = await env.BUCKET.get(`meta/${name}.json`);
	return obj ? ((await obj.json()) as Meta) : undefined;
};

const deleteVersion = async (env: Env, name: string, version: string) => {
	const prefix = `files/${name}/${version}/`;
	let cursor: string | undefined;
	do {
		const page = await env.BUCKET.list({ prefix, ...(cursor ? { cursor } : {}) });
		if (page.objects.length) await env.BUCKET.delete(page.objects.map((o) => o.key));
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor);
};

const summary = (m: Meta) => ({
	name: m.name,
	url: `https://intern-sites.raygen.dev/${m.name}/`,
	title: m.title,
	owner: m.owner,
	files: m.files.length,
	bytes: m.bytes,
	published_at: new Date(m.published_at).toISOString(),
});

/** A desk's request: /k/<owner>.<signature>/<route>. */
const desk = async (req: Request, env: Env, url: URL, ctx: ExecutionContext) => {
	if (!bearer(req, env.GATEWAY_TOKEN)) return fail(401, "Call this through the Sprites API gateway.");
	const [, , key = "", ...rest] = url.pathname.split("/");
	const dot = key.lastIndexOf(".");
	const owner = key.slice(0, dot);
	if (dot < 1 || !/^\d+$/.test(owner) || !same(key.slice(dot + 1), await sign(env.SITES_SECRET, owner)))
		return fail(403, "That site key is wrong. Use the key from your brief.");
	const route = rest.join("/");

	if (req.method === "GET" && route === "") return json({ owner: `Intern #${owner}` });
	if (req.method === "GET" && route === "sites") {
		const mine: Array<ReturnType<typeof summary>> = [];
		let cursor: string | undefined;
		do {
			const page = await env.BUCKET.list({
				prefix: "meta/",
				include: ["customMetadata"],
				...(cursor ? { cursor } : {}),
			});
			for (const o of page.objects)
				if (o.customMetadata?.owner === owner) {
					const m = await metaOf(env, o.key.slice(5, -5));
					if (m) mine.push(summary(m));
				}
			cursor = page.truncated ? page.cursor : undefined;
		} while (cursor);
		return json(mine);
	}

	const site = /^sites\/([^/]+)(?:\/(.*))?$/.exec(route);
	if (!site)
		return fail(
			404,
			"Routes: GET / | GET sites | PUT sites/<name>/v/<version>/<path> | POST sites/<name>/publish | DELETE sites/<name>",
		);
	const name = site[1] ?? "";
	const sub = site[2] ?? "";
	if (!NAME.test(name) || RESERVED.has(name))
		return fail(400, "A site name is 1 to 63 lowercase letters, digits and dashes, like blow-up-lowpolyphosphorus.");
	const meta = await metaOf(env, name);
	if (meta && meta.owner !== owner) return fail(409, `${name} belongs to Intern #${meta.owner}. Pick another name.`);

	const upload = /^v\/([^/]+)\/(.+)$/.exec(sub);
	if (req.method === "PUT" && upload) {
		const version = upload[1] ?? "";
		const path = cleanPath(upload[2] ?? "");
		if (!VERSION.test(version) || !path) return fail(400, "Bad version or file path.");
		const size = Number(req.headers.get("content-length") ?? Number.NaN);
		if (!(size <= MAX_FILE)) return fail(413, `Each file can be at most ${MAX_FILE / 1024 / 1024} MB.`);
		await env.BUCKET.put(`files/${name}/${version}/${path}`, req.body, {
			httpMetadata: { contentType: typeOf(path) },
		});
		return json({ ok: true });
	}

	if (req.method === "POST" && sub === "publish") {
		const body = (await req.json()) as { version?: string; files?: Array<string>; title?: string; spa?: boolean };
		const version = body.version ?? "";
		const files = [...new Set(body.files ?? [])];
		if (!VERSION.test(version)) return fail(400, "Bad version.");
		if (files.length === 0 || files.length > MAX_FILES) return fail(400, `A site has 1 to ${MAX_FILES} files.`);
		let bytes = 0;
		for (const f of files) {
			const path = cleanPath(f);
			const head = path ? await env.BUCKET.head(`files/${name}/${version}/${path}`) : null;
			if (!head) return fail(400, `${f} was not uploaded.`);
			bytes += head.size;
		}
		if (bytes > MAX_SITE) {
			ctx.waitUntil(deleteVersion(env, name, version));
			return fail(413, `A site can be at most ${MAX_SITE / 1024 / 1024} MB.`);
		}
		const now = Date.now();
		const next: Meta = {
			name,
			owner,
			title: (body.title ?? meta?.title ?? name).slice(0, 120),
			version,
			files,
			bytes,
			spa: body.spa ?? false,
			published_at: now,
			created_at: meta?.created_at ?? now,
		};
		await env.BUCKET.put(`meta/${name}.json`, JSON.stringify(next), {
			httpMetadata: { contentType: "application/json" },
			customMetadata: { owner },
		});
		if (meta && meta.version !== version) ctx.waitUntil(deleteVersion(env, name, meta.version));
		return json(summary(next));
	}

	if (req.method === "DELETE" && sub === "") {
		if (!meta) return fail(404, `There is no site called ${name}.`);
		await env.BUCKET.delete(`meta/${name}.json`);
		ctx.waitUntil(deleteVersion(env, name, meta.version));
		return json({ retired: name });
	}
	return fail(405, "That method does not work on this route.");
};

/** Every live site, newest first, as a plain page. */
const index = async (env: Env) => {
	const sites: Array<Meta> = [];
	let cursor: string | undefined;
	do {
		const page = await env.BUCKET.list({ prefix: "meta/", ...(cursor ? { cursor } : {}) });
		for (const o of page.objects) {
			const m = await metaOf(env, o.key.slice(5, -5));
			if (m) sites.push(m);
		}
		cursor = page.truncated ? page.cursor : undefined;
	} while (cursor && sites.length < 500);
	sites.sort((a, b) => b.published_at - a.published_at);
	const rows = sites
		.map(
			(m) =>
				`<li><a href="/${m.name}/">${escapeHtml(m.title)}</a> <span>/${m.name}/ · Intern #${m.owner} · ${new Date(m.published_at).toISOString().slice(0, 10)}</span></li>`,
		)
		.join("");
	return new Response(
		`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Intern sites</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#0a0a0a;color:#ededed;max-width:44rem;margin:3rem auto;padding:0 1rem}a{color:#fff}span{color:#888;font-size:.85em}li{margin:.4rem 0}</style>
<h1>Intern sites</h1><p>Things <a href="https://interns.raygen.dev/">Hack Club's interns</a> made, kept after their desks moved on.</p>
<ul>${rows || "<li>Nothing yet.</li>"}</ul>`,
		{ headers: { "content-type": "text/html; charset=utf-8", "cache-control": "public, max-age=60" } },
	);
};

const serve = async (req: Request, env: Env, url: URL) => {
	if (url.pathname === "/") return index(env);
	if (url.pathname === "/robots.txt") return new Response("User-agent: *\nAllow: /\n");
	const [, name = "", ...rest] = url.pathname.split("/");
	const meta = NAME.test(name) ? await metaOf(env, name) : undefined;
	if (!meta) {
		// A build that links /assets/x.js instead of assets/x.js: send it to the site the page came from.
		const from = /^https:\/\/intern-sites\.raygen\.dev\/([a-z0-9-]+)\//.exec(req.headers.get("referer") ?? "")?.[1];
		if (from && from !== name && (await metaOf(env, from)))
			return Response.redirect(`${url.origin}/${from}${url.pathname}${url.search}`, 302);
		return new Response("No intern site lives here.\n", { status: 404 });
	}
	if (rest.length === 0) return Response.redirect(`${url.origin}/${name}/${url.search}`, 301);
	let wanted: string;
	try {
		wanted = decodeURIComponent(rest.join("/"));
	} catch {
		return new Response("Bad path.\n", { status: 400 });
	}
	const files = new Set(meta.files);
	const path =
		wanted === "" || wanted.endsWith("/")
			? `${wanted}index.html`
			: files.has(wanted)
				? wanted
				: files.has(`${wanted}/index.html`)
					? undefined
					: files.has(`${wanted}.html`)
						? `${wanted}.html`
						: meta.spa && !/\.[a-z0-9]+$/i.test(wanted)
							? "index.html"
							: wanted;
	if (path === undefined) return Response.redirect(`${url.origin}/${name}/${rest.join("/")}/${url.search}`, 301);
	const obj = files.has(path)
		? await env.BUCKET.get(`files/${name}/${meta.version}/${path}`, { onlyIf: req.headers })
		: null;
	if (!obj) return new Response(`Not found in ${name}.\n`, { status: 404 });
	const headers = new Headers({
		"content-type": obj.httpMetadata?.contentType ?? typeOf(path),
		etag: obj.httpEtag,
		"cache-control": path.endsWith(".html") ? "public, max-age=0, must-revalidate" : "public, max-age=300",
		"x-content-type-options": "nosniff",
	});
	if (!("body" in obj)) return new Response(null, { status: 304, headers });
	return new Response(req.method === "HEAD" ? null : (obj as R2ObjectBody).body, { headers });
};

export default {
	async fetch(req, env, ctx) {
		const url = new URL(req.url);
		if (url.pathname.startsWith("/k/")) return desk(req, env, url, ctx);
		if (req.method !== "GET" && req.method !== "HEAD") return fail(405, "Sites are read-only here.");
		return serve(req, env, url);
	},
} satisfies ExportedHandler<Env>;
