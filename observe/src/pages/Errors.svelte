<script lang="ts" module>
export type Group = {
	fingerprint: string;
	service: string;
	kind: string;
	name: string;
	type: string;
	message: string;
	count: number;
	firstSeen: string;
	lastSeen: string;
	status: string;
	note: string | null;
	regression: boolean;
};
</script>

<script lang="ts">
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/svelte/segmented-control";
import Panel from "../lib/Panel.svelte";
import Status from "../lib/Status.svelte";
import { ago, count, load } from "../lib/state.svelte.ts";


let status: string | null = $state("open");
const data = load<Group[]>(() => `/api/errors?status=${status ?? "open"}`);
</script>

<Panel flush>
	<div class="border-b border-border px-3.5 py-2">
		<SegmentedControl aria-label="Status" bind:value={status}>
			<SegmentedControlIndicator />
			<SegmentedControlItem value="open">Open</SegmentedControlItem>
			<SegmentedControlItem value="fixed">Fixed</SegmentedControlItem>
			<SegmentedControlItem value="ignored">Ignored</SegmentedControlItem>
			<SegmentedControlItem value="all">All</SegmentedControlItem>
		</SegmentedControl>
	</div>
	{#if data.error}<p class="px-3.5 py-3 text-bad">{data.error}</p>{/if}
	<div class="divide-y divide-border/50">
		{#each data.data ?? [] as g (g.fingerprint)}
			<a href="/errors/{g.fingerprint}" class="flex items-start gap-4 px-3.5 py-2.5 hover:bg-muted/40">
				<div class="min-w-0 flex-1">
					<div class="flex items-center gap-2">
						<span class="num truncate">{g.type ? `${g.type}: ` : ""}{g.message || g.name}</span>
						{#if g.regression}<span class="rounded bg-warn/15 px-1.5 text-[11px] text-warn">regression</span>{/if}
					</div>
					<div class="mt-0.5 flex gap-2 text-muted-foreground">
						<span class="num">{g.kind === "span" ? g.name : `${g.name} log`}</span>
						<span>·</span>
						<span>{g.service}</span>
						{#if g.note}<span>·</span><span class="truncate">{g.note}</span>{/if}
					</div>
				</div>
				<div class="shrink-0 text-right">
					<div class="num">{count(g.count)}×</div>
					<div class="text-muted-foreground">{ago(g.lastSeen)}</div>
				</div>
				<div class="w-16 shrink-0 text-right"><Status status={g.status} /></div>
			</a>
		{:else}
			<p class="px-3.5 py-6 text-center text-muted-foreground">{data.loading ? "Loading…" : "No error groups here."}</p>
		{/each}
	</div>
</Panel>
