import { EMOJI } from "./persona.ts";

/**
 * Funny emojis for interns. A semoji service (SEMOJI_URL) searches the custom emoji of one Slack workspace by name or
 * by meaning. HR asks for one emoji, so every intern can sign a message with one of the workspace's own emoji. The
 * service needs no token. Without one, or if it does not answer, HR uses the built-in list.
 */

/** Queries that usually find a silly custom emoji. One query is picked for each new intern. */
export const FUNNY_QUERIES = [
	"this is fine",
	"party parrot",
	"spinning wheel",
	"pleading face",
	"salute",
	"screaming",
	"tiny cat",
	"thumbs up but wrong",
	"confetti",
	"rubber duck",
	"sweating",
	"very serious business",
] as const;

/** A Slack emoji name without colons, or undefined. Custom names are lowercase letters, digits, `_`, `-` and `+`. */
const tidyName = (raw: string): string | undefined => {
	const name = raw.trim().replaceAll(":", "").slice(0, 100);
	return /^[a-z0-9][a-z0-9_+-]*$/.test(name) ? name : undefined;
};

/**
 * One emoji name for a query. Returns undefined when the service has no match, fails or times out, so the caller can
 * use its own fallback. `mode` "keyword" skips the AI search and answers faster.
 */
export const findEmoji = async (
	/** The semoji service, without a trailing slash. */
	base: string,
	query: string,
	opts: { readonly mode?: "hybrid" | "keyword" | "semantic"; readonly timeoutMs?: number } = {},
): Promise<string | undefined> => {
	const url = new URL(`${base}/v1/emoji`);
	url.searchParams.set("q", query);
	url.searchParams.set("mode", opts.mode ?? "hybrid");
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(opts.timeoutMs ?? 4000),
			redirect: "error",
			headers: { accept: "text/plain" },
		});
		if (!response.ok) return undefined;
		return tidyName(await response.text());
	} catch {
		return undefined;
	}
};

/** Ranked emoji names for a query, best first. An empty array means no match or no service. */
export const searchEmoji = async (
	base: string,
	query: string,
	opts: {
		readonly mode?: "hybrid" | "keyword" | "semantic";
		readonly limit?: number;
		readonly timeoutMs?: number;
	} = {},
): Promise<readonly string[]> => {
	const url = new URL(`${base}/v1/search`);
	url.searchParams.set("q", query);
	url.searchParams.set("mode", opts.mode ?? "hybrid");
	url.searchParams.set("limit", String(Math.min(Math.max(opts.limit ?? 5, 1), 50)));
	try {
		const response = await fetch(url, {
			signal: AbortSignal.timeout(opts.timeoutMs ?? 4000),
			redirect: "error",
			headers: { accept: "application/json" },
		});
		if (!response.ok) return [];
		const body = (await response.json()) as { results?: readonly { name?: unknown }[] };
		return (body.results ?? [])
			.map((hit) => (typeof hit.name === "string" ? tidyName(hit.name) : undefined))
			.filter((name): name is string => name !== undefined);
	} catch {
		return [];
	}
};

/**
 * One funny emoji for a new intern, from the semoji service at `base` when there is one. Tries a few queries in order,
 * so a slow or empty answer from one query does not stop the hire. Falls back to the built-in list.
 */
export const funnyEmoji = async (base: string | undefined, timeoutMs = 3000): Promise<string> => {
	const picked = base === undefined ? [] : [...FUNNY_QUERIES].sort(() => Math.random() - 0.5).slice(0, 3);
	for (const query of picked) {
		const name = await findEmoji(base as string, query, { mode: "hybrid", timeoutMs });
		if (name !== undefined) return name;
	}
	return EMOJI[Math.floor(Math.random() * EMOJI.length)] as string;
};
