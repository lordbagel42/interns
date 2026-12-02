<script lang="ts">
import Chart from "../lib/Chart.svelte";
import Panel from "../lib/Panel.svelte";
import { bytes, load, ms, percent, view } from "../lib/state.svelte.ts";

interface Props {
	name?: string;
}

type Name = { name: string; unit: string; kind: string; series: number };
type Metric = {
	name: string;
	from: number;
	step: number;
	series: { unit: string; kind: string; attributes: Record<string, unknown>; points: { t: number; v: number }[] }[];
};

let { name }: Props = $props();
const names = load<Name[]>(() => "/api/metrics");
const chosen = $derived(
	name ?? names.data?.find((n) => n.name === "nodejs.eventloop.utilization")?.name ?? names.data?.[0]?.name,
);
const data = load<Metric | null>(() =>
	chosen ? `/api/metrics/${encodeURIComponent(chosen)}?since=${view.since}` : "/api/metrics",
);
const m = $derived(data.data && "series" in data.data ? data.data : undefined);
const COLORS = [
	"oklch(0.72 0.16 250)",
	"oklch(0.76 0.15 155)",
	"oklch(0.82 0.15 80)",
	"oklch(0.7 0.19 22)",
	"oklch(0.7 0.15 300)",
	"oklch(0.75 0.12 200)",
	"oklch(0.8 0.1 120)",
	"oklch(0.7 0.14 340)",
];
const describe = (a: Record<string, unknown>) =>
	Object.entries(a)
		.map(([k, v]) => `${k.split(".").at(-1)}=${v}`)
		.join(" ") || "all";
const unit = $derived(m?.series[0]?.unit ?? "");
const format = $derived(
	unit === "By"
		? bytes
		: unit === "1"
			? percent
			: unit === "ms"
				? ms
				: unit === "s"
					? (v: number) => ms(v * 1000)
					: (v: number) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toPrecision(3)),
);
const points = $derived.by(() => {
	if (!m) return [];
	const byT = new Map<number, Record<string, number> & { t: number }>();
	m.series.forEach((s, i) => {
		for (const p of s.points) {
			const row = byT.get(p.t) ?? { t: p.t };
			row[`s${i}`] = p.v;
			byT.set(p.t, row);
		}
	});
	return [...byT.values()].sort((a, b) => a.t - b.t);
});
const groups = $derived.by(() => {
	const out = new Map<string, Name[]>();
	for (const n of names.data ?? []) {
		const prefix = n.name.split(".").slice(0, 2).join(".");
		out.set(prefix, [...(out.get(prefix) ?? []), n]);
	}
	return [...out];
});
</script>

<div class="grid items-start gap-4 lg:grid-cols-[18rem_minmax(0,1fr)]">
	<Panel title="Metrics" flush>
		<nav aria-label="Metrics" class="max-h-[calc(100vh-9rem)] overflow-auto py-1">
			{#each groups as [prefix, list] (prefix)}
				<div class="px-3.5 pt-2 pb-1 text-[11px] uppercase text-muted-foreground">{prefix}</div>
				{#each list as n (n.name)}
					<a
						href="/metrics/{encodeURIComponent(n.name)}"
						aria-current={chosen === n.name ? "page" : undefined}
						class="num flex justify-between gap-2 px-3.5 py-1 text-[12px] hover:bg-muted aria-[current=page]:bg-muted aria-[current=page]:text-brand"
					>
						<span class="truncate">{n.name.split(".").slice(2).join(".") || n.name}</span>
						<span class="text-muted-foreground">{n.series > 1 ? n.series : ""}</span>
					</a>
				{/each}
			{/each}
		</nav>
	</Panel>
	{#if m}
		<Panel title={m.name}>
			{#snippet aside()}
				<span class="num">{m.series[0]?.kind ?? ""}{unit ? ` · ${unit}` : ""}</span>
			{/snippet}
			<Chart
				label={m.name}
				{points}
				from={m.from}
				step={m.step}
				height={300}
				{format}
				series={m.series.map((s, i) => ({ key: `s${i}`, label: describe(s.attributes), color: COLORS[i % COLORS.length], type: "line" }))}
			/>
			<div class="mt-3 flex flex-wrap gap-x-4 gap-y-1">
				{#each m.series as s, i (i)}
					<span class="num flex items-center gap-1.5 text-[11px] text-muted-foreground">
						<span class="size-2 rounded-sm" style:background={COLORS[i % COLORS.length]}></span>{describe(s.attributes)}
					</span>
				{/each}
			</div>
			{#if m.series[0]?.kind === "histogram"}
				<p class="mt-3 text-muted-foreground">Each point is the mean of the values recorded in that interval.</p>
			{:else if m.series[0]?.kind === "sum"}
				<p class="mt-3 text-muted-foreground">A counter: each point is how much it grew in that interval.</p>
			{/if}
		</Panel>
	{/if}
</div>
