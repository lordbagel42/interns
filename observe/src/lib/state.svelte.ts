/** The page's location, time range and live refresh, kept in the URL so a link reopens the same view. */

export const RANGES = ["15m", "1h", "6h", "24h", "7d"] as const;
export type Range = (typeof RANGES)[number];

const read = () => {
	const url = new URL(location.href);
	const since = url.searchParams.get("since") as Range | null;
	return { path: url.pathname.replace(/\/+$/, "") || "/", since: since && RANGES.includes(since) ? since : "1h" };
};

export const view = $state({ ...read(), live: true, tick: 0 });

const write = (replace = false) => {
	const href = `${view.path}${view.since === "1h" ? "" : `?since=${view.since}`}`;
	if (replace) history.replaceState(null, "", href);
	else history.pushState(null, "", href);
};

export const go = (path: string) => {
	view.path = path;
	write();
	scrollTo(0, 0);
};

export const setRange = (since: Range) => {
	view.since = since;
	write(true);
};

addEventListener("popstate", () => Object.assign(view, read()));

/** Links inside the page navigate without a reload. */
addEventListener("click", (event) => {
	const a = (event.target as Element).closest?.("a");
	if (!a || a.target || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
	const url = new URL(a.href);
	if (url.origin !== location.origin) return;
	event.preventDefault();
	go(url.pathname);
});

setInterval(() => {
	if (view.live && document.visibilityState === "visible") view.tick++;
}, 10_000);

export const api = async <T>(path: string, init?: RequestInit): Promise<T> => {
	const res = await fetch(path, init);
	const body = await res.json();
	if (!res.ok) throw new Error((body as { error?: string }).error ?? `HTTP ${res.status}`);
	return body as T;
};

/** Loads `path` now, and again when the range changes or the live clock ticks. */
export const load = <T>(path: () => string) => {
	const state = $state({ data: undefined as T | undefined, error: "", loading: true });
	$effect(() => {
		const url = path();
		void view.tick;
		let stale = false;
		state.loading = true;
		api<T>(url)
			.then((data) => {
				if (stale) return;
				state.data = data;
				state.error = "";
			})
			.catch((e: unknown) => {
				if (!stale) state.error = e instanceof Error ? e.message : String(e);
			})
			.finally(() => {
				if (!stale) state.loading = false;
			});
		return () => {
			stale = true;
		};
	});
	return state;
};

export const ms = (v: number | null | undefined) => {
	if (v === null || v === undefined || !Number.isFinite(v)) return "–";
	if (v < 1) return `${Math.round(v * 1000)}µs`;
	if (v < 100) return `${v.toFixed(1)}ms`;
	if (v < 1000) return `${Math.round(v)}ms`;
	if (v < 60_000) return `${(v / 1000).toFixed(v < 10_000 ? 2 : 1)}s`;
	const unit = (n: number, u: string) => (n ? ` ${n}${u}` : "");
	if (v < 3_600_000) return `${Math.floor(v / 60_000)}m${unit(Math.round((v % 60_000) / 1000), "s")}`;
	return `${Math.floor(v / 3_600_000)}h${unit(Math.round((v % 3_600_000) / 60_000), "m")}`;
};

export const count = (n: number | null | undefined) =>
	n === null || n === undefined ? "–" : n >= 10_000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n);

export const bytes = (n: number) =>
	n >= 1e9 ? `${(n / 1e9).toFixed(2)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(0)} MB` : `${(n / 1e3).toFixed(0)} kB`;

export const percent = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`;

export const clock = (t: number) =>
	new Date(t).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

export const when = (t: number) => {
	const d = new Date(t);
	const today = new Date().toDateString() === d.toDateString();
	return today ? clock(t) : `${d.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${clock(t)}`;
};

export const ago = (t: number | string) => {
	const s = (Date.now() - new Date(t).getTime()) / 1000;
	if (s < 60) return `${Math.max(0, Math.round(s))}s ago`;
	if (s < 3600) return `${Math.round(s / 60)}m ago`;
	if (s < 86400) return `${Math.round(s / 3600)}h ago`;
	return `${Math.round(s / 86400)}d ago`;
};

export const withRange = (path: string) => `${path}${path.includes("?") ? "&" : "?"}since=${view.since}`;
