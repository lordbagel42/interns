<script lang="ts">
import { SegmentedControl, SegmentedControlIndicator, SegmentedControlItem } from "@ui-sdk/svelte/segmented-control";
import { Switch, SwitchThumb } from "@ui-sdk/svelte/switch";
import { load, RANGES, type Range, setRange, view } from "./lib/state.svelte.ts";
import ErrorGroup from "./pages/ErrorGroup.svelte";
import Errors from "./pages/Errors.svelte";
import Logs from "./pages/Logs.svelte";
import Metrics from "./pages/Metrics.svelte";
import Operation from "./pages/Operation.svelte";
import Overview from "./pages/Overview.svelte";
import Query from "./pages/Query.svelte";
import Trace from "./pages/Trace.svelte";
import Traces from "./pages/Traces.svelte";

const nav = [
	{ href: "/", label: "Overview" },
	{ href: "/traces", label: "Traces" },
	{ href: "/logs", label: "Logs" },
	{ href: "/errors", label: "Errors" },
	{ href: "/metrics", label: "Metrics" },
	{ href: "/query", label: "Query" },
];

const parts = $derived(view.path.split("/").filter(Boolean).map(decodeURIComponent));
const section = $derived(`/${parts[0] ?? ""}`);
const open = load<unknown[]>(() => "/api/errors?status=open");
let range: Range = $state(view.since);
$effect(() => {
	if (range) setRange(range);
});
</script>

<div class="min-h-screen">
	<header class="sticky top-0 z-20 border-b border-border bg-background/90 backdrop-blur">
		<div class="mx-auto flex h-12 max-w-[1600px] items-center gap-6 px-4">
			<a href="/" class="flex items-center gap-2 font-medium">
				<span class="size-2.5 rounded-full bg-brand"></span>
				Observe
				<span class="text-muted-foreground">· front desk</span>
			</a>
			<nav aria-label="Sections" class="flex items-center gap-1">
				{#each nav as item (item.href)}
					<a
						href={item.href}
						aria-current={section === item.href ? "page" : undefined}
						class="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-muted-foreground hover:bg-muted hover:text-foreground aria-[current=page]:bg-muted aria-[current=page]:text-foreground"
					>
						{item.label}
						{#if item.href === "/errors" && open.data?.length}
							<span class="num rounded bg-bad/20 px-1.5 text-[11px] text-bad">{open.data.length}</span>
						{/if}
					</a>
				{/each}
			</nav>
			<div class="ms-auto flex items-center gap-4">
				<label class="flex items-center gap-2 text-muted-foreground">
					<Switch bind:checked={view.live}>
						<SwitchThumb />
					</Switch>
					Live
				</label>
				<SegmentedControl aria-label="Time range" bind:value={range}>
					<SegmentedControlIndicator />
					{#each RANGES as r (r)}
						<SegmentedControlItem value={r}>{r}</SegmentedControlItem>
					{/each}
				</SegmentedControl>
			</div>
		</div>
	</header>
	<main class="mx-auto max-w-[1600px] px-4 py-5">
		{#if section === "/traces" && parts[1]}
			<Trace id={parts[1]} />
		{:else if section === "/traces"}
			<Traces />
		{:else if section === "/logs"}
			<Logs />
		{:else if section === "/errors" && parts[1]}
			<ErrorGroup fingerprint={parts[1]} />
		{:else if section === "/errors"}
			<Errors />
		{:else if section === "/ops" && parts[1]}
			<Operation name={parts[1]} />
		{:else if section === "/metrics"}
			<Metrics name={parts[1]} />
		{:else if section === "/query"}
			<Query />
		{:else}
			<Overview />
		{/if}
	</main>
</div>
