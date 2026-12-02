<script lang="ts">
import { Input } from "@ui-sdk/svelte/input";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/svelte/segmented-control";
import { Switch, SwitchThumb } from "@ui-sdk/svelte/switch";
import Panel from "../lib/Panel.svelte";
import Status from "../lib/Status.svelte";
import { count, load, ms, view, when } from "../lib/state.svelte.ts";

type TraceRow = {
	traceId: string;
	name: string;
	service: string;
	start: number;
	duration: number;
	status: string;
	spans: number;
	errors: number;
};

let search = $state("");
let q = $state("");
let errorsOnly = $state(false);
let min: string | null = $state("0");
$effect(() => {
	const next = search.trim();
	const timer = setTimeout(() => (q = next), 300);
	return () => clearTimeout(timer);
});

const data = load<TraceRow[]>(
	() => `/api/traces?since=${view.since}&q=${encodeURIComponent(q)}&errors=${errorsOnly ? 1 : 0}&min=${min ?? 0}`,
);
const longest = $derived(Math.max(1, ...(data.data ?? []).map((t) => t.duration)));
</script>

<Panel title="Traces" flush>
	{#snippet aside()}
		<span>{data.data ? `${data.data.length}${data.data.length === 200 ? "+" : ""} traces` : ""}</span>
	{/snippet}
	<div class="flex flex-wrap items-center gap-4 border-b border-border px-3.5 py-2.5">
		<Input type="search" class="w-80" aria-label="Search span names and attributes, or a trace id" placeholder="Search span names, attributes or a trace id" bind:value={search} />
		<label class="flex items-center gap-2 text-muted-foreground">
			<Switch bind:checked={errorsOnly}><SwitchThumb /></Switch>
			With errors
		</label>
		<SegmentedControl aria-label="Minimum duration" bind:value={min}>
			<SegmentedControlIndicator />
			<SegmentedControlItem value="0">Any</SegmentedControlItem>
			<SegmentedControlItem value="100">≥100ms</SegmentedControlItem>
			<SegmentedControlItem value="1000">≥1s</SegmentedControlItem>
			<SegmentedControlItem value="10000">≥10s</SegmentedControlItem>
		</SegmentedControl>
	</div>
	{#if data.error}<p class="px-3.5 py-3 text-bad">{data.error}</p>{/if}
	<table class="w-full">
		<thead class="text-left text-muted-foreground">
			<tr class="border-b border-border">
				<th class="px-3.5 py-2 font-normal">Started</th>
				<th class="px-3 py-2 font-normal">Root span</th>
				<th class="px-3 py-2 text-right font-normal">Spans</th>
				<th class="px-3 py-2 font-normal">Status</th>
				<th class="px-3.5 py-2 font-normal">Duration</th>
			</tr>
		</thead>
		<tbody>
			{#each data.data ?? [] as t (t.traceId)}
				<tr class="border-b border-border/50 hover:bg-muted/40">
					<td class="num whitespace-nowrap px-3.5 py-1.5 text-muted-foreground">{when(t.start)}</td>
					<td class="max-w-0 truncate px-3 py-1.5" style="width: 45%">
						<a href="/traces/{t.traceId}" class="num hover:text-brand">{t.name}</a>
						{#if t.service !== "intern-front-desk"}<span class="ms-2 text-muted-foreground">{t.service}</span>{/if}
					</td>
					<td class="num px-3 text-right">{count(t.spans)}</td>
					<td class="px-3">
						{#if t.errors}<Status status="error" /> <span class="num text-bad">{t.errors}</span>{:else}<Status status="ok" />{/if}
					</td>
					<td class="px-3.5 py-1.5">
						<div class="flex items-center gap-2">
							<div class="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
								<div class="h-full {t.errors ? 'bg-bad' : 'bg-brand/70'}" style:width="{Math.max(1, (t.duration / longest) * 100)}%"></div>
							</div>
							<span class="num w-20 text-right">{ms(t.duration)}</span>
						</div>
					</td>
				</tr>
			{:else}
				<tr><td colspan="5" class="px-3.5 py-6 text-center text-muted-foreground">{data.loading ? "Loading…" : "No traces match."}</td></tr>
			{/each}
		</tbody>
	</table>
</Panel>
