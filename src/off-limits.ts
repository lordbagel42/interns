import { WebClient } from "@slack/web-api";

/**
 * Channels Intern HR never touches: any whose name says "announce", "bulletin" or "construct" (#announcements,
 * #hq-announce, #bulletin-board, #construction, …).
 */
const OFF_LIMITS = /announce|bulletin|construct/i;

/** Reads that only find out what a channel is called, which the guard itself needs. */
const ALLOWED = new Set(["conversations.info"]);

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
