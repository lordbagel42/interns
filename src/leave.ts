import { Schema } from "effect";

/**
 * Why HR wakes an intern on leave. Only a time (`cron`) exists now. A webhook, a GitHub event or a bug report state
 * change is another kind here, with its own fields, and the same `Leave` row and wake path.
 */
export const CronTrigger = Schema.Struct({
	kind: Schema.Literal("cron"),
	/** When to wake the intern, in milliseconds since the epoch. */
	at: Schema.Number,
	/** The zone the time was given in, such as `MST` or `America/Denver`. */
	zone: Schema.String,
	/** That time as HR says it in the thread, such as `Mon, Nov 30, 1:00 PM MST`. */
	text: Schema.String,
});
export const Trigger = Schema.Union([CronTrigger]);
export type Trigger = typeof Trigger.Type;
export type Cron = typeof CronTrigger.Type;

export const encodeTrigger = (trigger: Trigger) => JSON.stringify(trigger);
export const decodeTrigger = (json: string): Trigger => Schema.decodeUnknownSync(Trigger)(JSON.parse(json) as unknown);

/** The longest leave HR takes: the shift clock and the desk wait are for a pause, not for a sabbatical. */
export const LEAVE_LIMIT_MS = 30 * 24 * 3_600_000;

/** Fixed offsets for the zone names people type in a message; an IANA name such as `America/Denver` works too. */
const FIXED: Record<string, number> = {
	UTC: 0,
	GMT: 0,
	Z: 0,
	MST: -7,
	MDT: -6,
	PST: -8,
	PDT: -7,
	CST: -6,
	CDT: -5,
	EST: -5,
	EDT: -4,
	AKST: -9,
	AKDT: -8,
	HST: -10,
};

const HOUR = 3_600_000;

/** The zone's offset from UTC at one instant, in milliseconds, or undefined if the name means nothing. */
const offsetOf = (zone: string, at: number): number | undefined => {
	const fixed = FIXED[zone.toUpperCase()];
	if (fixed !== undefined) return fixed * HOUR;
	const sign = /^([+-])(\d{2}):?(\d{2})$/.exec(zone);
	if (sign) return (sign[1] === "-" ? -1 : 1) * (Number(sign[2]) * 60 + Number(sign[3])) * 60_000;
	try {
		const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" }).formatToParts(
			new Date(at),
		);
		const name = parts.find((p) => p.type === "timeZoneName")?.value ?? "";
		if (name === "GMT" || name === "UTC") return 0;
		const gmt = /GMT([+-])(\d{2}):(\d{2})/.exec(name);
		if (!gmt) return undefined;
		return (gmt[1] === "-" ? -1 : 1) * (Number(gmt[2]) * 60 + Number(gmt[3])) * 60_000;
	} catch {
		return undefined;
	}
};

/** The date and time on the wall in one zone at one instant. */
const wallOf = (zone: string, at: number) => {
	const parts = new Intl.DateTimeFormat("en-US", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(at));
	const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
	return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
};

/** `days` from now, on the wall of `zone`, at `hour:minute`, as an instant. Two passes settle a daylight-saving change. */
const atWallTime = (zone: string, now: number, days: number, hour: number, minute: number): number => {
	const wall = wallOf(zone, now + days * 24 * HOUR);
	const naive = Date.UTC(wall.year, wall.month - 1, wall.day, hour, minute);
	return naive - (offsetOf(zone, naive - (offsetOf(zone, now) ?? 0)) ?? 0);
};

/** How HR says an instant in a zone: in the zone itself for an IANA name, in UTC with the name for a fixed offset. */
const label = (at: number, zone: string): string => {
	const offset = offsetOf(zone, at);
	const named = /^[A-Za-z]+\/[A-Za-z_]+$/.test(zone);
	const shown = named ? at : at + (offset ?? 0);
	const text = new Intl.DateTimeFormat("en-US", {
		timeZone: named ? zone : "UTC",
		weekday: "short",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	}).format(new Date(shown));
	return `${text} ${named ? zone : zone.toUpperCase()}`;
};

const UNITS: Record<string, number> = {
	s: 1_000,
	sec: 1_000,
	secs: 1_000,
	second: 1_000,
	seconds: 1_000,
	m: 60_000,
	min: 60_000,
	mins: 60_000,
	minute: 60_000,
	minutes: 60_000,
	h: HOUR,
	hr: HOUR,
	hrs: HOUR,
	hour: HOUR,
	hours: HOUR,
	d: 24 * HOUR,
	day: 24 * HOUR,
	days: 24 * HOUR,
};

export type Parsed = { readonly ok: true; readonly trigger: Cron } | { readonly ok: false; readonly reason: string };

/**
 * Reads the time an intern asked to be woken at. Accepts a delay ("in 30 minutes"), an ISO 8601 time with an offset
 * ("2026-11-30T20:00:00Z"), or a time of day and zone ("1pm MST", "13:00 America/Denver"). A time of day means the
 * next time it comes around.
 */
export const parseLeave = (until: string, now = Date.now()): Parsed => {
	const text = until.trim();
	const broke = (why: string): Parsed => ({
		ok: false,
		reason: `HR cannot read "${text}" as a time (${why}). Give a delay like "in 30 minutes", an ISO 8601 time with an offset like "2026-11-30T20:00:00Z", or a time and zone like "1pm MST" or "13:00 America/Denver".`,
	});
	const done = (at: number, zone: string): Parsed => {
		if (!Number.isFinite(at)) return broke("that is not a date");
		if (at <= now + 30_000) return broke("that time is not in the future");
		if (at - now > LEAVE_LIMIT_MS) return broke("a leave is at most 30 days");
		return { ok: true, trigger: { kind: "cron", at, zone, text: label(at, zone) } };
	};

	const delay = /^in\s+(\d+)\s*([a-z]+)$/i.exec(text);
	if (delay) {
		const unit = UNITS[(delay[2] as string).toLowerCase()];
		if (unit === undefined) return broke(`"${delay[2]}" is not a unit of time`);
		return done(now + Number(delay[1]) * unit, "UTC");
	}

	const iso = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i.exec(text);
	if (iso) {
		const zone = (iso[3] as string).toUpperCase();
		const parsed = Date.parse(text.replace(" ", "T"));
		if (Number.isNaN(parsed)) return broke("that is not a date");
		return done(parsed, zone === "Z" ? "UTC" : zone);
	}

	const clock = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s+(\S+)$/i.exec(text);
	if (clock) {
		const zone = clock[4] as string;
		if (offsetOf(zone, now) === undefined) return broke(`HR does not know the zone "${zone}"`);
		let hour = Number(clock[1]);
		const minute = Number(clock[2] ?? 0);
		const meridiem = (clock[3] ?? "").toLowerCase();
		if (minute > 59) return broke("that is not a minute");
		if (meridiem) {
			if (hour < 1 || hour > 12) return broke("that is not an hour");
			hour = (hour % 12) + (meridiem === "pm" ? 12 : 0);
		}
		if (hour > 23) return broke("that is not an hour");
		const today = atWallTime(zone, now, 0, hour, minute);
		return done(today > now + 30_000 ? today : atWallTime(zone, now, 1, hour, minute), zone);
	}

	return broke("HR does not know that form");
};

/** How long an intern waits, as HR says it: "in 42 minutes", or "in 2 days". */
export const describeWait = (at: number, now = Date.now()): string => {
	const minutes = Math.max(1, Math.round((at - now) / 60_000));
	if (minutes < 60) return `in ${minutes} minute${minutes === 1 ? "" : "s"}`;
	const hours = Math.round(minutes / 60);
	if (hours < 36) return `in ${hours} hour${hours === 1 ? "" : "s"}`;
	const days = Math.round(hours / 24);
	return `in ${days} day${days === 1 ? "" : "s"}`;
};
