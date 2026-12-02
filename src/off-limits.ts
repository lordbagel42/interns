import { WebClient, type WebClientOptions } from "@slack/web-api";

/**
 * Channels Intern HR never touches: any whose name says "announce", "bulletin" or "construct" (#announcements,
 * #hq-announce, #bulletin-board, #construction, …).
 */
const OFF_LIMITS = /announce|bulletin|construct/i;

/** Reads that only find out what a channel is called, which the guard itself needs. */
const ALLOWED = new Set(["conversations.info"]);

/** Methods that put a message in a conversation, so a DM to a person on the blacklist must not go out. */
const SENDS = new Set(["chat.postMessage", "chat.postEphemeral", "chat.scheduleMessage"]);

/** A Slack user ID, the argument that makes chat.postMessage open a DM and post in it. */
const USER = /^U[A-Z0-9]{8,}$/;

/** A DM channel ID, which Slack gives each pair of people. */
const DM = /^D[A-Z0-9]{8,}$/;

/** The people interns may not send a direct message to, as Slack user IDs. HR reads it at every post. */
export type BlockedDms = () => ReadonlyArray<string>;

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

/** The members of the staff ping group, which are on the blacklist by default, kept for ten minutes. */
let staff: { users: ReadonlyArray<string>; at: number } | undefined;

/**
 * The member IDs in the "staff" user group of every workspace HR is in; nobody when there is no such group. A disabled
 * group still counts: its members are still staff. An org-wide install must name the workspace, so this asks for each.
 */
const staffUsers = async (web: WebClient): Promise<ReadonlyArray<string>> => {
	if (staff && Date.now() - staff.at < 600_000) return staff.users;
	try {
		const { teams } = (await web.auth.teams.list({})) as { teams?: ReadonlyArray<{ id?: string }> };
		const users = new Set<string>();
		for (const { id } of teams?.length ? teams : [{ id: undefined }]) {
			const r = (await web.usergroups.list({
				include_users: true,
				include_disabled: true,
				...(id ? { team_id: id } : {}),
			})) as { usergroups?: ReadonlyArray<{ handle?: string; users?: ReadonlyArray<string> }> };
			for (const u of r.usergroups?.find((g) => g.handle === "staff")?.users ?? []) users.add(u);
		}
		staff = { users: [...users], at: Date.now() };
		return staff.users;
	} catch (e) {
		console.warn(`reading the staff user group failed, so only DM_BLACKLIST is blocked: ${e}`);
		return [];
	}
};

/** Who sits at the other end of a DM channel, kept for ten minutes like a channel's name. */
const dmUsers = new Map<string, { user: string; at: number }>();

/** The user a DM channel reaches; undefined when Slack will not say. */
const dmUser = async (web: WebClient, channel: string): Promise<string | undefined> => {
	const known = dmUsers.get(channel);
	if (known && Date.now() - known.at < 600_000) return known.user;
	try {
		const r = (await web.conversations.info({ channel })) as { channel?: { user?: string } };
		const user = r.channel?.user;
		if (!user) return undefined;
		dmUsers.set(channel, { user, at: Date.now() });
		return user;
	} catch {
		return undefined;
	}
};

/**
 * A WebClient that refuses to touch an off-limits channel: post, react, pin, upload, read, anything. Every method,
 * filesUploadV2 included, goes through apiCall; the client binds them to it when it is built, so this is a subclass.
 * It also refuses to send a direct message to a person on HR's blacklist, by their user ID or by the DM's channel ID.
 * The blacklist is the settings' DM_BLACKLIST plus the members of the staff user group, who are on it by default.
 */
export class GuardedWebClient extends WebClient {
	private readonly blockedDms: BlockedDms | undefined;

	constructor(token: string, options?: WebClientOptions, blockedDms?: BlockedDms) {
		super(token, options);
		this.blockedDms = blockedDms;
	}

	override async apiCall(method: string, options?: Record<string, unknown>) {
		const o = options ?? {};
		const channels = [o.channel, o.channel_id, ...String(o.channels ?? "").split(",")].filter(
			(c): c is string => typeof c === "string" && c.trim() !== "",
		);
		if (!ALLOWED.has(method)) {
			for (const c of channels)
				if (await offLimits(this, c.trim()))
					throw new Error(
						`${c} is off limits. Intern HR does not touch channels with announce, bulletin or construct in the name.`,
					);
		}
		// A reply in a DM thread answers someone who wrote to HR (a hire by DM, an intern hired there), so only a new DM is refused.
		if (SENDS.has(method) && !o.thread_ts)
			for (const c of channels) {
				const target = c.trim();
				const user = USER.test(target) ? target : DM.test(target) ? await dmUser(this, target) : undefined;
				if (user === undefined) continue;
				const blocked = [...(this.blockedDms?.() ?? []), ...(await staffUsers(this))];
				if (blocked.includes(user))
					throw new Error(
						`${user} is on HR's DM blacklist, which holds the staff group by default. Intern HR does not send them direct messages. Post in a channel, or answer in your own thread.`,
					);
			}
		return super.apiCall(method, options);
	}
}
