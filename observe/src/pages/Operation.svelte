<script lang="ts">
import Chart from "../lib/Chart.svelte";
import Panel from "../lib/Panel.svelte";
import Stat from "../lib/Stat.svelte";
import { count, load, ms, view, when } from "../lib/state.svelte.ts";

interface Props {
	name: string;
}

type SpanRef = {
	trace_id: string;
	span_id: string;
	start: number;
	duration: number;
	status: string;
	status_message: string;
};
type Op = {
	name: string;
	from: number;
	step: number;
	count: number;
	errors: number;
	p50: number;
	p95: number;
	p99: number;
	max: number;
	total: number;
	buckets: { t: number; count: number; errors: number; p50: number; p95: number; max: number }[];
	histogram: { from: number; to: number | null; count: number }[];
	slowest: SpanRef[];
	failed: SpanRef[];
};

let { name }: Props = $props();
const data = load<Op>(() => `/api/operations/${encodeURIComponent(name)}?since=${view.since}`);
const o = $derived(data.data);
const latency = $derived(o?.buckets.map((b) => (b.count ? { t: b.t, p50: b.p50, p95: b.p95 } : { t: b.t })) ?? []);
const calls = $derived(o?.buckets.map((b) => ({ t: b.t, ok: b.count - b.errors, errors: b.errors })) ?? []);
const tallest = $derived(Math.max(1, ...(o?.histogram ?? []).map((h) => h.count)));
const label = (h: { from: number; to: number | null }) => (h.to === null ? `≥${ms(h.from)}` : `<${ms(h.to)}`);
</script>

<a href="/" class="text-muted-foreground hover:text-foreground">← Overview</a>
<h1 class="num mt-2 mb-4 text-lg break-all">{name}</h1>
{#if data.error}<p class="text-bad">{data.error}</p>{/if}
{#if o}
	<div class="grid gap-4">
		<div class="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
			<Stat label="Calls" value={count(o.count)} />
			<Stat label="Failed" value={count(o.errors)} tone={o.errors ? "bad" : "ok"} />
			<Stat label="p50" value={ms(o.p50)} />
			<Stat label="p95" value={ms(o.p95)} />
			<Stat label="p99" value={ms(o.p99)} />
			<Stat label="Max" value={ms(o.max)} hint="{ms(o.total)} in total" />
		</div>
		<div class="grid gap-4 xl:grid-cols-2">
			<Panel title="Latency">
				{#snippet aside()}
					<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm" style:background="oklch(0.72 0.16 250)"></span>p50</span>
					<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm" style:background="oklch(0.82 0.15 80)"></span>p95</span>
				{/snippet}
				<Chart
					label="Latency of {name}"
					points={latency}
					from={o.from}
					step={o.step}
					format={ms}
					series={[
						{ key: "p50", label: "p50", color: "oklch(0.72 0.16 250)", type: "line" },
						{ key: "p95", label: "p95", color: "oklch(0.82 0.15 80)", type: "line" },
					]}
				/>
			</Panel>
			<Panel title="Calls">
				<Chart
					label="Calls to {name}"
					points={calls}
					from={o.from}
					step={o.step}
					format={count}
					series={[
						{ key: "ok", label: "Calls", color: "oklch(0.72 0.16 250 / 60%)", type: "bar" },
						{ key: "errors", label: "Failed", color: "oklch(0.7 0.19 22)", type: "bar" },
					]}
				/>
			</Panel>
		</div>
		<Panel title="Duration distribution">
			<div class="flex h-36 items-end gap-1" role="img" aria-label="How many calls took how long">
				{#each o.histogram as h (h.from)}
					<div class="flex h-full flex-1 flex-col justify-end gap-1 text-center" title="{h.count} calls {label(h)}">
						<span class="num text-[10px] text-muted-foreground">{h.count || ""}</span>
						<div class="rounded-sm bg-brand/70" style:height="{(h.count / tallest) * 100}%" style:min-height={h.count ? "2px" : "0"}></div>
						<span class="num text-[10px] text-muted-foreground">{label(h)}</span>
					</div>
				{/each}
			</div>
		</Panel>
		<div class="grid gap-4 xl:grid-cols-2">
			{#each [["Slowest", o.slowest], ["Recent failures", o.failed]] as const as [title, list] (title)}
				<Panel {title} flush>
					<table class="w-full table-fixed">
						<tbody>
							{#each list as s (s.span_id)}
								<tr class="border-b border-border/50 hover:bg-muted/40">
									<td class="num w-32 px-3.5 py-1.5 text-muted-foreground">{when(s.start)}</td>
									<td class="num truncate px-3 text-bad" title={s.status_message}>{s.status === "error" ? s.status_message || "failed" : ""}</td>
									<td class="num w-24 px-3 text-right">{ms(s.duration)}</td>
									<td class="w-24 px-3.5 text-right"><a class="text-brand hover:underline" href="/traces/{s.trace_id}">trace →</a></td>
								</tr>
							{:else}
								<tr><td class="px-3.5 py-4 text-center text-muted-foreground">None.</td></tr>
							{/each}
						</tbody>
					</table>
				</Panel>
			{/each}
		</div>
	</div>
{/if}
