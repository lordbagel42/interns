import { DurableObject } from "cloudflare:workers";
import PostalMime from "postal-mime";

/**
 * The interns' post office. Every intern gets name@interns.raygen.dev:
 * - Mail in: the front desk opens a mailbox at hire, which adds an Email Routing rule for that address (a subdomain
 *   has no catch-all), and the email handler stores what arrives and tells the front desk.
 * - Mail out and reading: desks call /m/<key>/… through a Sprites Custom API connector, which adds GATEWAY_TOKEN.
 *   The key is name.signature (an HMAC of the name with MAIL_SECRET, which only the front desk and this Worker know),
 *   so teammates who share a desk still each read only their own mailbox.
 */
interface Env {
	EMAIL: SendEmail;
	POST_OFFICE: DurableObjectNamespace<PostOffice>;
	DOMAIN: string;
	ZONE_ID: string;
	FRONT_DESK: string;
	GATEWAY_TOKEN: string;
	MAIL_SECRET: string;
	CF_API_TOKEN: string;
}

type Mailbox = { local: string; name: string; rule_id: string | null; opened_at: number };
type Attachment = { filename: string; type: string; size: number };
type Message = {
	id: number;
	mailbox: string;
	direction: "in" | "out";
	from_addr: string;
	from_name: string;
	to_addr: string;
	subject: string;
	text: string;
	html: string;
	message_id: string;
	references_ids: string;
	attachments: string;
	at: number;
	read: number;
};

/** Mail each intern may send in a day, so one intern cannot hurt the domain's sending reputation. */
const SENDS_PER_DAY = 25;
/** Email Routing allows 200 rules a domain; past this, the oldest mailboxes lose their rule (and stop getting mail). */
const MAX_RULES = 180;
/** Attachments bigger than this are listed but not kept (a Durable Object row holds at most 2 MB). */
const MAX_ATTACHMENT = 1_500_000;

/** One SQLite-backed Durable Object holds every mailbox: little mail, and one place to look. */
export class PostOffice extends DurableObject<Env> {
	private sql = this.ctx.storage.sql;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.sql.exec(`
			CREATE TABLE IF NOT EXISTS mailboxes (local TEXT PRIMARY KEY, name TEXT NOT NULL, rule_id TEXT, opened_at INTEGER NOT NULL);
			CREATE TABLE IF NOT EXISTS messages (
				id INTEGER PRIMARY KEY AUTOINCREMENT, mailbox TEXT NOT NULL, direction TEXT NOT NULL,
				from_addr TEXT NOT NULL, from_name TEXT NOT NULL, to_addr TEXT NOT NULL, subject TEXT NOT NULL,
				text TEXT NOT NULL, html TEXT NOT NULL, message_id TEXT NOT NULL, references_ids TEXT NOT NULL,
				attachments TEXT NOT NULL, at INTEGER NOT NULL, read INTEGER NOT NULL DEFAULT 0);
			CREATE INDEX IF NOT EXISTS messages_by_mailbox ON messages (mailbox, id);
			CREATE TABLE IF NOT EXISTS attachments (message INTEGER NOT NULL, n INTEGER NOT NULL, content BLOB NOT NULL, PRIMARY KEY (message, n));
		`);
	}

	mailbox(local: string): Mailbox | null {
		return this.sql.exec<Mailbox>("SELECT * FROM mailboxes WHERE local = ?", local).toArray()[0] ?? null;
	}

	open(local: string, name: string): Mailbox {
		this.sql.exec(
			"INSERT INTO mailboxes (local, name, opened_at) VALUES (?, ?, ?) ON CONFLICT (local) DO UPDATE SET name = excluded.name, opened_at = excluded.opened_at",
			local,
			name,
			Date.now(),
		);
		return this.mailbox(local) as Mailbox;
	}

	setRule(local: string, ruleId: string | null) {
		this.sql.exec("UPDATE mailboxes SET rule_id = ? WHERE local = ?", ruleId, local);
	}

	/** Mailboxes with a routing rule, oldest first. */
	ruled(): Array<Mailbox> {
		return this.sql.exec<Mailbox>("SELECT * FROM mailboxes WHERE rule_id IS NOT NULL ORDER BY opened_at").toArray();
	}

	store(m: Omit<Message, "id" | "read">, files: Array<ArrayBuffer | null>): number {
		const row = this.sql
			.exec<{ id: number }>(
				`INSERT INTO messages (mailbox, direction, from_addr, from_name, to_addr, subject, text, html, message_id, references_ids, attachments, at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
				m.mailbox,
				m.direction,
				m.from_addr,
				m.from_name,
				m.to_addr,
				m.subject,
				m.text,
				m.html,
				m.message_id,
				m.references_ids,
				m.attachments,
				m.at,
			)
			.one();
		files.forEach((content, n) => {
			if (content) this.sql.exec("INSERT INTO attachments VALUES (?, ?, ?)", row.id, n, content);
		});
		return row.id;
	}

	list(local: string, direction: "in" | "out", after: number, limit: number) {
		return this.sql
			.exec<Pick<Message, "id" | "from_addr" | "from_name" | "to_addr" | "subject" | "at" | "read" | "attachments">>(
				"SELECT id, from_addr, from_name, to_addr, subject, at, read, attachments FROM messages WHERE mailbox = ? AND direction = ? AND id > ? ORDER BY id DESC LIMIT ?",
				local,
				direction,
				after,
				limit,
			)
			.toArray();
	}

	message(local: string, id: number, markRead: boolean): Message | null {
		const m = this.sql.exec<Message>("SELECT * FROM messages WHERE mailbox = ? AND id = ?", local, id).toArray()[0];
		if (m && markRead) this.sql.exec("UPDATE messages SET read = 1 WHERE id = ?", id);
		return m ?? null;
	}

	attachment(local: string, id: number, n: number): ArrayBuffer | null {
		if (!this.message(local, id, false)) return null;
		return (
			this.sql
				.exec<{ content: ArrayBuffer }>("SELECT content FROM attachments WHERE message = ? AND n = ?", id, n)
				.toArray()[0]?.content ?? null
		);
	}

	sentSince(local: string, since: number): number {
		return this.sql
			.exec<{ n: number }>(
				"SELECT count(*) AS n FROM messages WHERE mailbox = ? AND direction = 'out' AND at > ?",
				local,
				since,
			)
			.one().n;
	}
}

const office = (env: Env) => env.POST_OFFICE.get(env.POST_OFFICE.idFromName("post-office"));
const json = (body: unknown, status = 200) => Response.json(body, { status });
const fail = (status: number, error: string) => json({ error }, status);

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
/** The signature in a mailbox key; the front desk computes the same one (src/mailroom.ts). */
const sign = async (secret: string, local: string) => {
	const key = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(secret),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`mailbox:${local}`))).slice(0, 24);
};
const same = (a: string, b: string) => {
	const x = new TextEncoder().encode(a);
	const y = new TextEncoder().encode(b);
	return x.byteLength === y.byteLength && crypto.subtle.timingSafeEqual(x, y);
};
const bearer = (req: Request, secret: string) =>
	same(req.headers.get("authorization") ?? "", `Bearer ${secret}`) && secret.length >= 32;

const cf = (env: Env, method: string, path: string, body?: unknown) =>
	fetch(`https://api.cloudflare.com/client/v4/zones/${env.ZONE_ID}/email/routing/rules${path}`, {
		method,
		headers: { authorization: `Bearer ${env.CF_API_TOKEN}`, "content-type": "application/json" },
		...(body ? { body: JSON.stringify(body) } : {}),
	}).then(async (r) => ({ ok: r.ok, body: (await r.json()) as { result?: { id?: string }; errors?: unknown } }));

/** Opens (or reopens) a mailbox and makes sure Email Routing sends its address here. */
const openMailbox = async (env: Env, local: string, name: string) => {
	const po = office(env);
	const box = await po.open(local, name);
	if (box.rule_id) return box;
	const ruled = await po.ruled();
	for (const old of ruled.slice(0, Math.max(0, ruled.length - MAX_RULES + 1))) {
		await cf(env, "DELETE", `/${old.rule_id}`);
		await po.setRule(old.local, null);
	}
	const made = await cf(env, "POST", "", {
		name: `intern ${local}`,
		enabled: true,
		matchers: [{ type: "literal", field: "to", value: `${local}@${env.DOMAIN}` }],
		actions: [{ type: "worker", value: ["intern-mail"] }],
	});
	if (!made.ok || !made.body.result?.id)
		throw new Error(`Email Routing refused the rule: ${JSON.stringify(made.body.errors)}`);
	await po.setRule(local, made.body.result.id);
	return { ...box, rule_id: made.body.result.id };
};

const toText = (html: string) =>
	html
		.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
		.replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/\n\s*\n\s*\n+/g, "\n\n")
		.trim();

/** A desk's request: /m/<local>.<signature>/<route>. */
const desk = async (req: Request, env: Env, url: URL) => {
	if (!bearer(req, env.GATEWAY_TOKEN)) return fail(401, "Call this through the Sprites API gateway.");
	const [, , key = "", ...rest] = url.pathname.split("/");
	const dot = key.lastIndexOf(".");
	const local = key.slice(0, dot).toLowerCase();
	if (dot < 1 || !same(key.slice(dot + 1), await sign(env.MAIL_SECRET, local)))
		return fail(403, "That mailbox key is wrong. Use the key from your brief.");
	const po = office(env);
	const box = await po.mailbox(local);
	if (!box) return fail(404, "HR never opened this mailbox.");
	const route = rest.join("/");
	const address = `${local}@${env.DOMAIN}`;
	const limit = Math.min(Number(url.searchParams.get("limit") ?? 20) || 20, 100);
	const after = Number(url.searchParams.get("after") ?? 0) || 0;

	if (req.method === "GET" && route === "")
		return json({ address, name: box.name, receiving: box.rule_id !== null, sends_per_day: SENDS_PER_DAY });
	if (req.method === "GET" && (route === "inbox" || route === "sent"))
		return json((await po.list(local, route === "inbox" ? "in" : "out", after, limit)).map(summary));
	const read = /^messages\/(\d+)(?:\/attachments\/(\d+))?$/.exec(route);
	if (req.method === "GET" && read) {
		const id = Number(read[1]);
		if (read[2] !== undefined) {
			const content = await po.attachment(local, id, Number(read[2]));
			if (!content) return fail(404, "No such attachment, or it was too big to keep.");
			return new Response(content, { headers: { "content-type": "application/octet-stream" } });
		}
		const m = await po.message(local, id, true);
		if (!m) return fail(404, "No such message in your mailbox.");
		return json({
			...summary(m),
			text: m.text,
			has_html: m.html !== "",
			...(url.searchParams.has("html") ? { html: m.html } : {}),
			message_id: m.message_id,
		});
	}
	if (req.method === "POST" && route === "send") return send(req, env, box, address);
	return fail(
		404,
		"Routes: GET / | GET inbox | GET sent | GET messages/<id> | GET messages/<id>/attachments/<n> | POST send",
	);
};

const summary = (
	m: Pick<Message, "id" | "from_addr" | "from_name" | "to_addr" | "subject" | "at" | "read" | "attachments">,
) => ({
	id: m.id,
	from: m.from_name ? `${m.from_name} <${m.from_addr}>` : m.from_addr,
	to: m.to_addr,
	subject: m.subject,
	date: new Date(m.at).toISOString(),
	read: m.read === 1,
	attachments: (JSON.parse(m.attachments) as Array<Attachment>).map((a, n) => ({ n, ...a })),
});

const send = async (req: Request, env: Env, box: Mailbox, address: string) => {
	const po = office(env);
	const body = (await req.json().catch(() => null)) as {
		to?: string | Array<string>;
		cc?: string | Array<string>;
		subject?: string;
		text?: string;
		html?: string;
		reply_to_id?: number;
	} | null;
	if (!body) return fail(400, "Send JSON: {to, subject, text, html?, cc?, reply_to_id?}.");
	if ((await po.sentSince(box.local, Date.now() - 86_400_000)) >= SENDS_PER_DAY)
		return fail(429, `You sent ${SENDS_PER_DAY} emails in the last day. That is the limit.`);
	const original = body.reply_to_id ? await po.message(box.local, body.reply_to_id, false) : null;
	if (body.reply_to_id && !original) return fail(404, "reply_to_id is not a message in your mailbox.");
	const list = (v?: string | Array<string>) =>
		(v === undefined ? [] : Array.isArray(v) ? v : v.split(",")).map((s) => s.trim()).filter(Boolean);
	const to = list(body.to ?? original?.from_addr);
	const cc = list(body.cc);
	if (to.length === 0) return fail(400, "Give at least one address in to.");
	if (to.length + cc.length > 10) return fail(400, "Send to at most 10 addresses at once.");
	const subject =
		body.subject ?? (original ? (/^re:/i.test(original.subject) ? original.subject : `Re: ${original.subject}`) : "");
	if (!subject || !(body.text || body.html)) return fail(400, "Give a subject and a text (or html) body.");
	const references = original ? `${original.references_ids} ${original.message_id}`.trim() : "";
	try {
		const sent = await env.EMAIL.send({
			to,
			...(cc.length ? { cc } : {}),
			from: { email: address, name: `${box.name} (Hack Club intern)` },
			subject,
			...(body.text ? { text: body.text } : { text: toText(body.html ?? "") }),
			...(body.html ? { html: body.html } : {}),
			...(original?.message_id ? { headers: { "In-Reply-To": original.message_id, References: references } } : {}),
		});
		const id = await po.store(
			{
				mailbox: box.local,
				direction: "out",
				from_addr: address,
				from_name: box.name,
				to_addr: [...to, ...cc].join(", "),
				subject,
				text: body.text ?? toText(body.html ?? ""),
				html: body.html ?? "",
				message_id: sent.messageId ?? "",
				references_ids: references,
				attachments: "[]",
				at: Date.now(),
			},
			[],
		);
		return json({ sent: true, id, to, subject });
	} catch (e) {
		return fail(502, `Cloudflare did not send it: ${e instanceof Error ? e.message : String(e)}`);
	}
};

export default {
	async fetch(req, env) {
		const url = new URL(req.url);
		if (url.pathname.startsWith("/m/")) return desk(req, env, url);
		// The front desk opens a mailbox when it hires an intern.
		if (req.method === "POST" && url.pathname === "/mailboxes") {
			if (!bearer(req, env.MAIL_SECRET)) return fail(401, "Front desk only.");
			const { local, name } = (await req.json()) as { local: string; name: string };
			if (!/^[a-z0-9][a-z0-9.-]{0,40}$/.test(local)) return fail(400, "Bad mailbox name.");
			try {
				const box = await openMailbox(env, local, name);
				return json({ address: `${local}@${env.DOMAIN}`, receiving: box.rule_id !== null });
			} catch (e) {
				return fail(502, String(e));
			}
		}
		return new Response("Intern mail. Interns use the mail command on their desks.\n");
	},

	async email(message, env, ctx) {
		const local = message.to.split("@")[0]?.toLowerCase() ?? "";
		const po = office(env);
		const box = await po.mailbox(local);
		if (!box) return message.setReject("No intern works here by that name.");
		const raw = await new Response(message.raw).arrayBuffer();
		const parsed = await PostalMime.parse(raw);
		const html = parsed.html ?? "";
		const attachments = parsed.attachments.map((a) => ({
			filename: a.filename ?? "attachment",
			type: a.mimeType,
			size: typeof a.content === "string" ? a.content.length : a.content.byteLength,
		}));
		const id = await po.store(
			{
				mailbox: local,
				direction: "in",
				from_addr: parsed.from?.address ?? message.from,
				from_name: parsed.from?.name ?? "",
				to_addr: message.to,
				subject: parsed.subject ?? "(no subject)",
				text: (parsed.text?.trim() || toText(html)).slice(0, 100_000),
				html: html.length <= 400_000 ? html : "",
				message_id: parsed.messageId ?? "",
				references_ids: parsed.references ?? "",
				attachments: JSON.stringify(attachments),
				at: Date.now(),
			},
			parsed.attachments.map((a) => {
				const bytes = typeof a.content === "string" ? new TextEncoder().encode(a.content).buffer : a.content;
				return bytes.byteLength <= MAX_ATTACHMENT ? (bytes as ArrayBuffer) : null;
			}),
		);
		// The front desk tells the intern, if they are at work.
		ctx.waitUntil(
			fetch(`${env.FRONT_DESK}/mail/arrived`, {
				method: "POST",
				headers: { authorization: `Bearer ${env.MAIL_SECRET}`, "content-type": "application/json" },
				body: JSON.stringify({
					local,
					id,
					from: parsed.from?.name
						? `${parsed.from.name} <${parsed.from.address}>`
						: (parsed.from?.address ?? message.from),
					subject: parsed.subject ?? "(no subject)",
				}),
			}).catch(() => {}),
		);
	},
} satisfies ExportedHandler<Env>;
