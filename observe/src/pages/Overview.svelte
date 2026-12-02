<script lang="ts">
import Chart from "../lib/Chart.svelte";
import Panel from "../lib/Panel.svelte";
import Stat from "../lib/Stat.svelte";
import { bytes, count, load, ms, percent, view } from "../lib/state.svelte.ts";

type Op = {
	name: string;
	count: number;
	errors: number;
	p50: number;
	p95: number;
	p99: number;
	max: number;
	total: number;
};
type Series = { t: number; v: number }[];
type Overview = {
	from: number;
	step: number;
	buckets: { t: number; spans: number; errors: number }[];
	totals: {
		spans: number;
		errorSpans: number;
		traces: number;
		logs: number;
		errorLogs: number;
		openErrors: number;
		rootP50: number;
		rootP95: number;
	};
	operations: Op[];
	runtime: { eventLoop: Series; cpu: Series; memory: Series; heap: Series };
};

const data = load<Overview>(() => `/api/overview?since=${view.since}`);
const o = $derived(data.data);
let sort: keyof Op = $state("total");
const ops = $derived(
	[...(o?.operations ?? [])].sort((a, b) =>
		sort === "name" ? a.name.localeCompare(b.name) : (b[sort] as number) - (a[sort] as number),
	),
);
const maxTotal = $derived(Math.max(1, ...(o?.operations ?? []).map((op) => op.total)));
const traffic = $derived(
	o?.buckets.map((b) => ({ t: b.t, ok: b.spans - Math.min(b.spans, b.errors), errors: b.errors })) ?? [],
);
const runtime = (s: Series) => s.map((p) => ({ t: p.t, v: p.v }));
const columns: { key: keyof Op; label: string }[] = [
	{ key: "count", label: "Count" },
	{ key: "errors", label: "Errors" },
	{ key: "p50", label: "p50" },
	{ key: "p95", label: "p95" },
	{ key: "p99", label: "p99" },
	{ key: "max", label: "Max" },
	{ key: "total", label: "Time spent" },
];
</script>

{#if data.error}
	<p class="text-bad">{data.error}</p>
{/if}
{#if o}
	<div class="grid gap-4">
		<div class="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
			<Stat label="Traces" value={count(o.totals.traces)} hint="{count(o.totals.spans)} spans" />
			<Stat label="Trace p50" value={ms(o.totals.rootP50)} hint="root span duration" />
			<Stat label="Trace p95" value={ms(o.totals.rootP95)} />
			<Stat
				label="Failed spans"
				value={count(o.totals.errorSpans)}
				tone={o.totals.errorSpans ? "bad" : "ok"}
				hint="{o.totals.spans ? percent(o.totals.errorSpans / o.totals.spans) : '0%'} of spans"
			/>
			<Stat label="Error logs" value={count(o.totals.errorLogs)} tone={o.totals.errorLogs ? "bad" : "ok"} hint="{count(o.totals.logs)} logs" />
			<a href="/errors" class="block"
				><Stat label="Open error groups" value={count(o.totals.openErrors)} tone={o.totals.openErrors ? "bad" : "ok"} hint="see Errors" /></a
			>
		</div>

		<Panel title="Spans">
			{#snippet aside()}
				<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm bg-brand/60"></span>ok</span>
				<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm bg-bad"></span>errors</span>
			{/snippet}
			<Chart
				label="Spans and errors over time"
				points={traffic}
				from={o.from}
				step={o.step}
				height={170}
				format={count}
				series={[
					{ key: "ok", label: "Spans", color: "oklch(0.72 0.16 250 / 60%)", type: "bar" },
					{ key: "errors", label: "Errors", color: "oklch(0.7 0.19 22)", type: "bar" },
				]}
			/>
		</Panel>

		<div class="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
			<Panel title="Event loop utilization">
				<Chart label="Event loop utilization" points={runtime(o.runtime.eventLoop)} from={o.from} step={o.step} height={110} format={percent} series={[{ key: "v", label: "Utilization", color: "oklch(0.82 0.15 80)", type: "line" }]} />
			</Panel>
			<Panel title="CPU">
				<Chart label="Process CPU utilization" points={runtime(o.runtime.cpu)} from={o.from} step={o.step} height={110} format={percent} series={[{ key: "v", label: "CPU", color: "oklch(0.76 0.15 155)", type: "line" }]} />
			</Panel>
			<Panel title="Memory (RSS)">
				<Chart label="Process memory" points={runtime(o.runtime.memory)} from={o.from} step={o.step} height={110} format={bytes} series={[{ key: "v", label: "RSS", color: "oklch(0.72 0.16 250)", type: "line" }]} />
			</Panel>
			<Panel title="V8 heap used">
				<Chart label="V8 heap used" points={runtime(o.runtime.heap)} from={o.from} step={o.step} height={110} format={bytes} series={[{ key: "v", label: "Heap", color: "oklch(0.7 0.15 300)", type: "line" }]} />
			</Panel>
		</div>

		<Panel title="Operations" flush>
			{#snippet aside()}
				<span>{o.operations.length} span names · click a column to sort</span>
			{/snippet}
			<div class="overflow-x-auto">
				<table class="w-full">
					<thead class="text-left text-muted-foreground">
						<tr class="border-b border-border">
							<th class="px-3.5 py-2 font-normal"
								><button type="button" class="hover:text-foreground" onclick={() => (sort = "name")}>Name</button></th
							>
							{#each columns as c (c.key)}
								<th class="px-3 py-2 text-right font-normal">
									<button
										type="button"
										class="hover:text-foreground {sort === c.key ? 'text-foreground' : ''}"
										onclick={() => (sort = c.key)}>{c.label}{sort === c.key ? " ↓" : ""}</button
									>
								</th>
							{/each}
						</tr>
					</thead>
					<tbody>
						{#each ops as op (op.name)}
							<tr class="border-b border-border/50 hover:bg-muted/40">
								<td class="max-w-0 truncate px-3.5 py-1.5" style="width: 40%">
									<a href="/ops/{encodeURIComponent(op.name)}" class="num hover:text-brand">{op.name}</a>
								</td>
								<td class="num px-3 text-right">{count(op.count)}</td>
								<td class="num px-3 text-right {op.errors ? 'text-bad' : 'text-muted-foreground'}">{op.errors || "–"}</td>
								<td class="num px-3 text-right">{ms(op.p50)}</td>
								<td class="num px-3 text-right">{ms(op.p95)}</td>
								<td class="num px-3 text-right text-muted-foreground">{ms(op.p99)}</td>
								<td class="num px-3 text-right text-muted-foreground">{ms(op.max)}</td>
								<td class="px-3 py-1.5">
									<div class="flex items-center justify-end gap-2">
										<div class="h-1.5 w-20 overflow-hidden rounded-full bg-muted">
											<div class="h-full bg-brand/70" style:width="{(op.total / maxTotal) * 100}%"></div>
										</div>
										<span class="num w-16 text-right">{ms(op.total)}</span>
									</div>
								</td>
							</tr>
						{:else}
							<tr><td colspan="8" class="px-3.5 py-6 text-center text-muted-foreground">No spans in this range.</td></tr>
						{/each}
					</tbody>
				</table>
			</div>
		</Panel>
	</div>
{:else if data.loading}
	<p class="text-muted-foreground">Loading…</p>
{/if}
