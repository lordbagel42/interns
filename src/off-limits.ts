import { WebClient } from "@slack/web-api";

/**
 * Channels Intern HR never touches: any whose name says "announce", "bulletin" or "construct" (#announcements,
 * #hq-announce, #bulletin-board, #construction, …).
 */
const OFF_LIMITS = /announce|bulletin|construct/i;

/** Reads that only find out what a channel is called, which the guard itself needs. */
const ALLOWED = new Set(["conversations.info"]);

/** A Slack user ID, which chat.postMessage accepts to open a direct message and post in it. */
const USER = /^U[A-Z0-9]{8,}$/;

/** A direct message channel ID, which Slack gives each pair of people. */
const DM = /^D[A-Z0-9]{8,}$/;

const names = new Map<string, { name: string; at: number }>();

/**
 * Whether a channel is off limits, by ID or name. Fails closed: a channel whose name Slack won't give is off limits.
 * The one exception is a private channel when the app lacks groups:read: HR was invited there and can work in it, so
 * only its name is unknown. DMs and user IDs have no channel name and are fine.
 */
export const offLimits = async (web: WebClient, channel: string): Promise<boolean> => {
	if (!/^[CG][A-Z0-9]{8,}$/.test(channel)) return OFF_LIMITS.test(channel);
	const known = names.get(channel);
	if (known && Date.now() - known.at < 600_000) return OFF_LIMITS.test(known.name);
	try {
		const r = (await web.conversations.info({ channel })) as { channel?: { name?: string } };
		const name = r.channel?.name ?? "";
		names.set(channel, { name, at: Date.now() });
		return OFF_LIMITS.test(name);
	} catch (e) {
		return (e as { data?: { error?: string; needed?: string } }).data?.needed !== "groups:read";
	}
};

/** Who sits at the other end of a DM channel, kept for ten minutes like a channel's name. */
const dmUsers = new Map<string, { user: string; at: number }>();

/**
 * The person a direct message to `target` reaches: a user ID answers itself, and a DM channel ID asks Slack.
 * Undefined means the target is not a direct message, or Slack will not say.
 */
export const dmUser = async (web: WebClient, target: string): Promise<string | undefined> => {
	if (USER.test(target)) return target;
	if (!DM.test(target)) return undefined;
	const known = dmUsers.get(target);
	if (known && Date.now() - known.at < 600_000) return known.user;
	try {
		const r = (await web.conversations.info({ channel: target })) as { channel?: { user?: string } };
		const user = r.channel?.user;
		if (!user) return undefined;
		dmUsers.set(target, { user, at: Date.now() });
		return user;
	} catch {
		return undefined;
	}
};

/** The people in each thread, kept for ten minutes, by channel and thread timestamp. */
const crowds = new Map<string, { users: ReadonlyArray<string>; at: number }>();

/**
 * The member IDs in a thread: the person who started it and every person who sent a message in it. This is the
 * whitelist for direct messages, so a person who never wrote in the thread is not in it. An empty list means Slack
 * did not answer, and then nobody is on it.
 */
export const threadPeople = async (web: WebClient, channel: string, thread: string): Promise<ReadonlyArray<string>> => {
	const key = `${channel}:${thread}`;
	const known = crowds.get(key);
	if (known && Date.now() - known.at < 600_000) return known.users;
	try {
		const r = (await web.conversations.replies({ channel, ts: thread, limit: 1000 })) as {
			messages?: ReadonlyArray<{ user?: string }>;
		};
		const users = [...new Set((r.messages ?? []).map((m) => m.user).filter((u): u is string => !!u))];
		crowds.set(key, { users, at: Date.now() });
		return users;
	} catch (e) {
		console.warn(`reading the people in thread ${key} failed, so no direct message is allowed there: ${e}`);
		return [];
	}
};

/** People a person in the thread let in by hand, kept for the life of the process. */
const approved = new Map<string, Set<string>>();

/** The people the thread's creator let in by hand, by channel and thread timestamp. */
export const approvedDms = (channel: string, thread: string): ReadonlyArray<string> => [
	...(approved.get(`${channel}:${thread}`) ?? []),
];

/** Adds a person to a thread's whitelist, after its creator approved the popup in Slack. */
export const allowDm = (channel: string, thread: string, user: string) => {
	const key = `${channel}:${thread}`;
	const users = approved.get(key) ?? new Set<string>();
	users.add(user);
	approved.set(key, users);
};

/** An open request to add a person to a thread's whitelist, with the one-time code in its button. */
export type DmAsk = {
	readonly channel: string;
	readonly thread: string;
	readonly target: string;
	readonly requester: string;
	readonly ts: string;
};

/** Open requests by their one-time code, and by what they ask for, so a retry does not ask again. */
const asks = new Map<string, DmAsk>();
const askKeys = new Map<string, string>();

/** The open request for this thread and person, if the intern already asked for it. */
export const openDmAsk = (channel: string, thread: string, target: string): DmAsk | undefined => {
	const nonce = askKeys.get(`${channel}:${thread}:${target}`);
	return nonce === undefined ? undefined : asks.get(nonce);
};

/** Remembers an open request and returns its one-time code. */
export const askDm = (nonce: string, ask: DmAsk) => {
	asks.set(nonce, ask);
	askKeys.set(`${ask.channel}:${ask.thread}:${ask.target}`, nonce);
	return nonce;
};

/** The open request with this one-time code, without taking it out. */
export const getDmAsk = (nonce: string): DmAsk | undefined => asks.get(nonce);

/** Takes an open request out, so a click works once. */
export const takeDmAsk = (nonce: string): DmAsk | undefined => {
	const ask = asks.get(nonce);
	if (!ask) return undefined;
	asks.delete(nonce);
	askKeys.delete(`${ask.channel}:${ask.thread}:${ask.target}`);
	return ask;
};

/**
 * Whether a direct message to `target` may go out: the whitelist is the people in the thread, the person who
 * started it and everyone who sent a message in it, plus the people its creator let in by hand.
 */
export const mayDm = async (web: WebClient, channel: string, thread: string, target: string): Promise<boolean> => {
	const user = await dmUser(web, target);
	if (user === undefined) return false;
	return (await threadPeople(web, channel, thread)).includes(user) || approvedDms(channel, thread).includes(user);
};

/**
 * A WebClient that refuses to touch an off-limits channel: post, react, pin, upload, read, anything. Every method,
 * filesUploadV2 included, goes through apiCall; the client binds them to it when it is built, so this is a subclass.
 */
export class GuardedWebClient extends WebClient {
	override async apiCall(method: string, options?: Record<string, unknown>) {
		if (!ALLOWED.has(method)) {
			const o = options ?? {};
			const channels = [o.channel, o.channel_id, ...String(o.channels ?? "").split(",")].filter(
				(c): c is string => typeof c === "string" && c.trim() !== "",
			);
			for (const c of channels)
				if (await offLimits(this, c.trim()))
					throw new Error(
						`${c} is off limits. Intern HR does not touch channels with announce, bulletin or construct in the name.`,
					);
		}
		return super.apiCall(method, options);
	}
}
