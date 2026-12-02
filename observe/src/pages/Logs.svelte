<script lang="ts">
import { Button } from "@ui-sdk/svelte/button";
import { Input } from "@ui-sdk/svelte/input";
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/svelte/segmented-control";
import Panel from "../lib/Panel.svelte";
import Status from "../lib/Status.svelte";
import { api, load, view, when } from "../lib/state.svelte.ts";

type Log = {
	id: number;
	time: number;
	severity: string;
	body: string;
	trace_id: string | null;
	span_id: string | null;
	scope: string;
	attributes: Record<string, unknown>;
};

let search = $state("");
let q = $state("");
let severity: string | null = $state("0");
$effect(() => {
	const next = search.trim();
	const timer = setTimeout(() => (q = next), 300);
	return () => clearTimeout(timer);
});
const url = $derived(`/api/logs?since=${view.since}&severity=${severity ?? 0}&q=${encodeURIComponent(q)}`);
const data = load<Log[]>(() => url);
let older: Log[] = $state([]);
let more = $state(true);
$effect(() => {
	void url;
	older = [];
	more = true;
});
const rows = $derived([...(data.data ?? []), ...older]);
let open: number | null = $state(null);

const loadOlder = async () => {
	const last = rows.at(-1);
	if (!last) return;
	const next = await api<Log[]>(`${url}&before=${last.time}`);
	older = [...older, ...next];
	more = next.length === 300;
};
</script>

<Panel title="Logs" flush>
	{#snippet aside()}
		<span>{rows.length} shown, newest first</span>
	{/snippet}
	<div class="flex flex-wrap items-center gap-4 border-b border-border px-3.5 py-2.5">
		<Input type="search" class="w-96" aria-label="Search log text, attributes or a trace id" placeholder="Search log text, attributes or a trace id" bind:value={search} />
		<SegmentedControl aria-label="Severity" bind:value={severity}>
			<SegmentedControlIndicator />
			<SegmentedControlItem value="0">All</SegmentedControlItem>
			<SegmentedControlItem value="13">Warnings and up</SegmentedControlItem>
			<SegmentedControlItem value="17">Errors</SegmentedControlItem>
		</SegmentedControl>
	</div>
	{#if data.error}<p class="px-3.5 py-3 text-bad">{data.error}</p>{/if}
	<div class="divide-y divide-border/50">
		{#each rows as l (l.id)}
			<div class="px-3.5 py-1.5 hover:bg-muted/30">
				<button type="button" class="flex w-full items-start gap-3 text-left" aria-expanded={open === l.id} onclick={() => (open = open === l.id ? null : l.id)}>
					<span class="num w-32 shrink-0 text-muted-foreground">{when(l.time)}</span>
					<span class="w-14 shrink-0"><Status status={l.severity} /></span>
					<span class="num min-w-0 flex-1 {open === l.id ? 'whitespace-pre-wrap break-words' : 'truncate'}">{l.body}</span>
				</button>
				{#if open === l.id}
					<div class="ms-[11.5rem] mt-2 mb-1 grid gap-1">
						{#if l.trace_id}
							<a class="num text-brand hover:underline" href="/traces/{l.trace_id}">trace {l.trace_id} →</a>
						{/if}
						{#each Object.entries(l.attributes) as [k, v] (k)}
							<div class="num text-[11px] break-all whitespace-pre-wrap">
								<span class="text-muted-foreground">{k}</span> {typeof v === "string" ? v : JSON.stringify(v)}
							</div>
						{/each}
						<div class="num text-[11px] text-muted-foreground">scope {l.scope}</div>
					</div>
				{/if}
			</div>
		{:else}
			<p class="px-3.5 py-6 text-center text-muted-foreground">{data.loading ? "Loading…" : "No logs match."}</p>
		{/each}
	</div>
	{#if rows.length >= 300 && more}
		<div class="border-t border-border px-3.5 py-2.5"><Button onclick={loadOlder}>Load older</Button></div>
	{/if}
</Panel>
