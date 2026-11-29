import type { WebClient } from "@slack/web-api";

/** Channels Intern HR never touches: any whose name says "announce" (#announcements, #hq-announce, …). */
const OFF_LIMITS = /announce/i;

/** Reads that only find out what a channel is called, which the guard itself needs. */
const ALLOWED = new Set(["conversations.info"]);

const names = new Map<string, { name: string; at: number }>();

/**
 * Whether a channel is off limits, by ID or name. Fails closed: a channel whose name Slack won't give is off limits,
 * since HR could not post there anyway. DMs and user IDs have no channel name and are fine.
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
	} catch {
		return true;
	}
};

/**
 * Makes every call through `web` refuse to touch an off-limits channel: post, react, pin, upload, read, anything. All
 * of a WebClient's methods, filesUploadV2 included, go through apiCall, so this one place covers them.
 */
export const guard = (web: WebClient): WebClient => {
	const apiCall = web.apiCall.bind(web);
	web.apiCall = async (method, options) => {
		if (!ALLOWED.has(method)) {
			const o = (options ?? {}) as Record<string, unknown>;
			const channels = [o.channel, o.channel_id, ...String(o.channels ?? "").split(",")].filter(
				(c): c is string => typeof c === "string" && c.trim() !== "",
			);
			for (const c of channels)
				if (await offLimits(web, c.trim()))
					throw new Error(`${c} is an announcement channel. Intern HR does not touch announcement channels.`);
		}
		return apiCall(method, options);
	};
	return web;
};
