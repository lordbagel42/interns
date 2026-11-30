import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { AppConfig } from "./config.ts";

/** What an intern can listen for. "comments" covers issue and pull request comments. */
export const WatchKind = Schema.Literals(["comments", "issues", "pulls"]);
export type WatchKind = typeof WatchKind.Type;

export const WATCH_KINDS: ReadonlyArray<WatchKind> = ["comments", "issues", "pulls"];

/** How often a subscription asks GitHub what's new, and how long one may listen for. */
const POLL_MS = 15_000;
const MAX_SECONDS = 600;

export type WatchRequest = {
	/** "owner/repo", or a github.com URL. */
	readonly repo: string;
	readonly kinds: ReadonlyArray<WatchKind>;
	/** Only events made by this GitHub login, ignored when empty. */
	readonly author: string | undefined;
	/** Give up on its own after this long, in seconds. */
	readonly seconds: number;
};

/** One new thing on GitHub, already worded for the intern, plus an ID so a poll never repeats itself. */
export type GithubEvent = {
	readonly key: string;
	readonly text: string;
};

export type Subscription = {
	readonly repo: string;
	/** False once it was stopped or ran out of time, so HR stops counting the intern as listening. */
	readonly running: () => boolean;
	/** Stops the subscription now. Safe to call twice. */
	readonly stop: () => void;
};

export class GithubError extends Schema.TaggedError<GithubError>()("GithubError", {
	message: Schema.String,
}) {}

const asRecord = (v: unknown): Record<string, unknown> => (typeof v === "object" && v !== null ? { ...v } : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** GitHub's `owner/repo`, from what an intern typed. */
const repoPath = (repo: string) =>
	repo
		.trim()
		.replace(/^https?:\/\/(www\.)?github\.com\//i, "")
		.replace(/\.git$/, "")
		.replace(/\/+$/, "");

const live = (s: string) => s.replace(/\s+/g, " ").trim();

const quote = (body: string, limit = 400) => {
	const flat = live(body);
	return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
};

/**
 * GitHub for HR: one read-only subscription per intern, polled through the REST API. Nothing is installed on a repo, so
 * no webhook and no admin rights. Without GITHUB_TOKEN, HR reads through the desk's Sprites GitHub connector instead.
 */
export class Github extends Context.Service<
	Github,
	{
		/**
		 * Starts listening for new events in `request.repo` and hands each one to `deliver`, oldest first. Returns at once;
		 * the polling runs in the background until `stop` or `request.seconds`, whichever comes first.
		 */
		watch(
			request: WatchRequest,
			deliver: (event: GithubEvent) => Promise<void>,
			/** Without GITHUB_TOKEN, reads a GitHub REST path through the intern's desk instead: its Sprites GitHub connector. */
			viaDesk?: (path: string) => Promise<unknown>,
		): Effect.Effect<Subscription, GithubError>;
	}
>()("interns/Github") {
	static readonly layer = Layer.effect(
		Github,
		Effect.gen(function* () {
			const { githubToken, githubApiBase } = yield* AppConfig;

			const watch = Effect.fn("Github.watch")(function* (
				request: WatchRequest,
				deliver: (event: GithubEvent) => Promise<void>,
				viaDesk?: (path: string) => Promise<unknown>,
			) {
				const repo = repoPath(request.repo);
				if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
					return yield* new GithubError({
						message: `"${request.repo}" isn't a repo; use owner/repo, e.g. lordbagel42/interns.`,
					});
				const token = Option.map(githubToken, Redacted.value);
				if (Option.isNone(token) && !viaDesk)
					return yield* new GithubError({
						message:
							"HR has no GITHUB_TOKEN set and no GitHub connector to read through, so it can't read GitHub events. Say so in the thread and carry on without it.",
					});
				/** A GitHub REST path's JSON: with HR's token when it has one, otherwise through the desk's connector. */
				const fetchJson = async (path: string): Promise<unknown> => {
					if (Option.isNone(token)) return (viaDesk as (path: string) => Promise<unknown>)(path);
					const res = await fetch(`${githubApiBase}${path}`, {
						headers: {
							accept: "application/vnd.github+json",
							authorization: `Bearer ${token.value}`,
							"user-agent": "intern-hr",
							"x-github-api-version": "2022-11-28",
						},
					});
					if (!res.ok) throw new Error(`${res.status} ${quote(await res.text(), 160)}`);
					return res.json();
				};
				// The token or connector may see private repos. Interns take requests from anyone in Slack, so they only watch
				// public ones.
				const visibility = yield* Effect.tryPromise({
					try: async () => {
						const body = asRecord(await fetchJson(`/repos/${repo}`));
						return body.private === false && body.visibility === "public" ? "public" : "private";
					},
					catch: (e) =>
						new GithubError({
							message: `HR couldn't look up ${repo} on GitHub (${e instanceof Error ? e.message : e}).`,
						}),
				});
				if (visibility !== "public")
					return yield* new GithubError({
						message: `${repo} isn't a public repo, and interns only watch public repos.`,
					});
				const kinds = request.kinds.length > 0 ? request.kinds : (["comments"] as ReadonlyArray<WatchKind>);
				const author = request.author?.trim().replace(/^@/, "").toLowerCase() || undefined;
				const seconds = Math.min(MAX_SECONDS, Math.max(15, Math.round(request.seconds)));
				// Only what happens from now on: an intern wants replies, not the backlog of an old repo.
				const since = Date.now();
				let stopped = false;
				let complained = false;
				const seen = new Set<string>();

				const get = async (path: string): Promise<ReadonlyArray<unknown>> => {
					const body = await fetchJson(path);
					return Array.isArray(body) ? body : [];
				};

				/** Everything new since the last poll, worded for the intern. */
				const poll = async (): Promise<ReadonlyArray<GithubEvent>> => {
					const wanted = kinds.includes("comments")
						? [
								...(await get(`/repos/${repo}/issues/comments?sort=created&direction=desc&per_page=50`)),
								...(await get(`/repos/${repo}/pulls/comments?sort=created&direction=desc&per_page=50`)),
							]
						: [];
					const issues = kinds.includes("issues")
						? [...(await get(`/repos/${repo}/issues?state=all&sort=created&direction=desc&per_page=50`))]
						: [];
					const pulls = kinds.includes("pulls")
						? [...(await get(`/repos/${repo}/pulls?state=all&sort=created&direction=desc&per_page=50`))]
						: [];
					const events: GithubEvent[] = [];
					for (const raw of wanted) {
						const item = asRecord(raw);
						const at = Date.parse(str(item.created_at));
						if (!Number.isFinite(at) || at < since) continue;
						const key = `comment:${str(item.id)}`;
						if (seen.has(key)) continue;
						const user = str(asRecord(item.user).login);
						if (author && user.toLowerCase() !== author) continue;
						const where = str(item.html_url).includes("/pull/") ? "pull request" : "issue";
						const number = typeof item.number === "number" ? `#${item.number}` : "";
						events.push({
							key,
							text: `[GitHub] ${user} commented on ${repo}${number} (${where}):\n${quote(str(item.body))}\n${str(item.html_url)}`,
						});
						seen.add(key);
					}
					for (const [list, key2, what] of [
						[issues, "issue", "opened or updated an issue"],
						[pulls, "pull", "opened or updated a pull request"],
					] as const) {
						for (const raw of list) {
							const item = asRecord(raw);
							if (key2 === "issue" && item.pull_request !== undefined) continue;
							const at = Date.parse(str(item.updated_at ?? item.created_at));
							if (!Number.isFinite(at) || at < since) continue;
							const key = `${key2}:${str(item.number)}:${str(item.updated_at)}`;
							if (seen.has(key)) continue;
							const user = str(asRecord(item.user).login);
							if (author && user.toLowerCase() !== author) continue;
							events.push({
								key,
								text: `[GitHub] ${user} ${what} in ${repo}: "${live(str(item.title))}"\n${str(item.html_url)}`,
							});
							seen.add(key);
						}
					}
					return events;
				};

				const sleep = (ms: number) =>
					new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, ms);
						// The loop checks `stopped` after every sleep, so a stopped subscription never waits long.
						timer.unref?.();
					});

				const loop = async () => {
					while (!stopped && Date.now() < deadline) {
						try {
							for (const event of await poll()) {
								if (stopped) return;
								await deliver(event);
							}
						} catch (e) {
							// One note, not one every poll: a bad repo or a revoked token would otherwise flood the intern.
							if (!complained && !stopped) {
								complained = true;
								await deliver({
									key: "error",
									text: `[GitHub] HR couldn't read events from ${repo}: ${String(e instanceof Error ? e.message : e)}. The subscription is still running; you can keep working.`,
								}).catch(() => undefined);
							}
						}
						await sleep(POLL_MS);
					}
				};

				const deadline = Date.now() + seconds * 1000;
				yield* Effect.sync(() => {
					void loop();
				});
				yield* Effect.logInfo(`github: ${repo} watched for ${kinds.join(", ")} for up to ${seconds}s`);
				return {
					repo,
					running: () => !stopped && Date.now() < deadline,
					stop: () => {
						stopped = true;
					},
				};
			});

			return { watch };
		}),
	);
}
