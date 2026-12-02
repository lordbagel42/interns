<script lang="ts">
import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
import { Button } from "@ui-sdk/svelte/button";
import {
	createWaterfallController,
	visibleWaterfallRows,
	Waterfall,
	WaterfallAxis,
	type WaterfallAxisState,
	WaterfallBar,
	WaterfallCell,
	WaterfallColumnHeader,
	type WaterfallData,
	type WaterfallDataItem,
	WaterfallHeaderRow,
	WaterfallIndicator,
	WaterfallRow,
	WaterfallRowHeader,
	WaterfallTick,
} from "@ui-sdk/svelte/waterfall";
import Panel from "../lib/Panel.svelte";
import Status from "../lib/Status.svelte";
import { api, ms, when } from "../lib/state.svelte.ts";

interface Props {
	id: string;
}

type Span = {
	trace_id: string;
	span_id: string;
	parent_id: string | null;
	name: string;
	service: string;
	kind: number;
	start: number;
	duration: number;
	status: string;
	status_message: string;
	scope: string;
	attributes: Record<string, unknown>;
	events: { name: string; time: number; attributes: Record<string, unknown> }[];
};
type Log = {
	id: number;
	time: number;
	severity: string;
	body: string;
	span_id: string | null;
	attributes: Record<string, unknown>;
};

let { id }: Props = $props();
let spans: Span[] = $state([]);
let logs: Log[] = $state([]);
let error = $state("");
let loaded = $state(false);

$effect(() => {
	const trace = id;
	loaded = false;
	api<{ spans: Span[]; logs: Log[] }>(`/api/traces/${trace}`)
		.then((r) => {
			spans = r.spans;
			logs = r.logs;
		})
		.catch((e: unknown) => (error = String(e)))
		.finally(() => (loaded = true));
});

const KINDS = ["", "internal", "server", "client", "producer", "consumer"];
const t0 = $derived(Math.min(...spans.map((s) => s.start), ...logs.map((l) => l.time)));
const end = $derived(Math.max(...spans.map((s) => s.start + s.duration)));
const byId = $derived(new Map(spans.map((s) => [s.span_id, s])));
const items: WaterfallData = $derived.by(() => {
	const children = new Map<string, Span[]>();
	for (const s of spans) {
		const parent = s.parent_id && byId.has(s.parent_id) ? s.parent_id : "";
		children.set(parent, [...(children.get(parent) ?? []), s]);
	}
	const build = (parent: string): WaterfallDataItem[] =>
		(children.get(parent) ?? []).map((s) => {
			const kids = build(s.span_id);
			return {
				value: s.span_id,
				label: s.name,
				start: s.start - t0,
				duration: Math.max(s.duration, 0.001),
				...(kids.length ? { children: kids } : {}),
			};
		});
	return build("");
});
const branches = $derived(spans.filter((s) => spans.some((c) => c.parent_id === s.span_id)).map((s) => s.span_id));
let expanded: string[] = $state([]);
let selected: string | null = $state(null);
let primed = "";
$effect(() => {
	if (!loaded || primed === id) return;
	primed = id;
	expanded = branches;
	selected = spans.find((s) => s.status === "error")?.span_id ?? spans.find((s) => !s.parent_id)?.span_id ?? null;
});
const rows = $derived(visibleWaterfallRows(items, expanded));
const spans_ = createWaterfallController();
const current = $derived(selected ? byId.get(selected) : undefined);
const spanLogs = $derived(current ? logs.filter((l) => l.span_id === current.span_id) : []);
const looseLogs = $derived(logs.filter((l) => !l.span_id || !byId.has(l.span_id)));
const errors = $derived(spans.filter((s) => s.status === "error").length);
const root = $derived(spans.find((s) => !s.parent_id || !byId.has(s.parent_id)));
const show = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const barColor = (s: Span | undefined) =>
	s?.status === "error"
		? "oklch(0.7 0.19 22)"
		: s?.kind === 2
			? "oklch(0.76 0.15 155)"
			: s?.kind === 3
				? "oklch(0.72 0.16 250)"
				: "oklch(0.7 0.13 290)";
</script>

{#if error}<p class="text-bad">{error}</p>{/if}
{#if loaded && spans.length === 0 && logs.length === 0}
	<p class="text-muted-foreground">No spans or logs for trace <span class="num">{id}</span> yet. Spans arrive when they end.</p>
{:else if spans.length}
	<div class="mb-4 flex flex-wrap items-baseline gap-x-5 gap-y-1">
		<h1 class="num text-lg">{root?.name ?? spans[0].name}</h1>
		<span class="num text-muted-foreground">{id}</span>
		<span class="text-muted-foreground">{when(t0)}</span>
		<span class="num">{ms(end - t0)}</span>
		<span class="text-muted-foreground">{spans.length} spans</span>
		{#if errors}<span class="text-bad">{errors} failed</span>{/if}
	</div>
	<div class="grid items-start gap-4 xl:grid-cols-[minmax(0,1fr)_28rem]">
		<Panel flush>
			<div class="flex items-center gap-2 border-b border-border px-3.5 py-2">
				<Button onclick={() => spans_.expandAll()}>Expand all</Button>
				<Button onclick={() => spans_.collapseAll()}>Collapse all</Button>
				<span class="ms-auto flex items-center gap-3 text-muted-foreground">
					<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm" style:background="oklch(0.76 0.15 155)"></span>server</span>
					<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm" style:background="oklch(0.72 0.16 250)"></span>client</span>
					<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm" style:background="oklch(0.7 0.13 290)"></span>internal</span>
					<span class="flex items-center gap-1.5"><span class="size-2 rounded-sm bg-bad"></span>failed</span>
				</span>
			</div>
			<div class="max-h-[calc(100vh-13rem)] overflow-auto">
				<Waterfall
					aria-label="Spans of trace {id}"
					items={items}
					controller={spans_}
					bind:expanded
					bind:value={selected}
					format={(v) => ms(v)}
				>
					<WaterfallHeaderRow>
						<WaterfallColumnHeader class="px-3.5 text-left font-normal">Span</WaterfallColumnHeader>
						<WaterfallColumnHeader class="pe-2 text-right font-normal">Duration</WaterfallColumnHeader>
						<WaterfallColumnHeader aria-label="Timeline">
							<WaterfallAxis maxTicks={6}>
								{#snippet children({ ticks }: WaterfallAxisState)}
									{#each ticks.filter((t) => t.position > 4 && t.position < 96) as tick (tick.time)}
										<WaterfallTick time={tick.time}>{tick.label}</WaterfallTick>
									{/each}
								{/snippet}
							</WaterfallAxis>
						</WaterfallColumnHeader>
					</WaterfallHeaderRow>
					{#each rows as { item } (item.value)}
						{@const s = byId.get(item.value)}
						<WaterfallRow value={item.value}>
							<WaterfallRowHeader>
								{#if item.children}
									<WaterfallIndicator><ChevronRightIcon class="size-3.5" aria-hidden="true" /></WaterfallIndicator>
								{:else}
									<span class="inline-block w-3.5"></span>
								{/if}
								<span class="num truncate {s?.status === 'error' ? 'text-bad' : ''}">{item.label}</span>
							</WaterfallRowHeader>
							<WaterfallCell>{ms(item.duration)}</WaterfallCell>
							<WaterfallBar style="--bar: {barColor(s)}" />
						</WaterfallRow>
					{/each}
				</Waterfall>
			</div>
		</Panel>

		<div class="grid gap-4 xl:sticky xl:top-16">
			{#if current}
				<Panel>
					<div class="grid gap-3">
						<div>
							<div class="num text-[15px] break-all">{current.name}</div>
							<div class="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
								<Status status={current.status} />
								<span>{KINDS[current.kind] || "unspecified"}</span>
								<span>·</span>
								<span>{current.service}</span>
								<span>·</span>
								<span class="num">{ms(current.duration)}</span>
								<span>at +{ms(current.start - t0)}</span>
							</div>
							{#if current.status_message}<p class="num mt-2 text-bad break-words">{current.status_message}</p>{/if}
						</div>
						{#each current.events as e, i (i)}
							<div class="rounded-md border border-border p-2.5">
								<div class="flex items-center justify-between">
									<span class={e.name === "exception" ? "text-bad" : ""}>{e.name}</span>
									<span class="num text-muted-foreground">+{ms(e.time - t0)}</span>
								</div>
								{#if e.name === "exception"}
									<div class="num mt-1 break-words">{show(e.attributes["exception.type"])}: {show(e.attributes["exception.message"])}</div>
									{#if e.attributes["exception.stacktrace"]}
										<pre class="num mt-2 max-h-64 overflow-auto text-[11px] whitespace-pre-wrap text-muted-foreground">{show(e.attributes["exception.stacktrace"])}</pre>
									{/if}
								{:else}
									{#each Object.entries(e.attributes) as [k, v] (k)}
										<div class="num text-[11px] text-muted-foreground">{k}={show(v)}</div>
									{/each}
								{/if}
							</div>
						{/each}
						<table class="w-full table-fixed">
							<tbody>
								{#each Object.entries(current.attributes).sort(([a], [b]) => a.localeCompare(b)) as [k, v] (k)}
									<tr class="border-t border-border/50 align-top">
										<td class="num w-2/5 py-1 pe-2 break-all text-muted-foreground">{k}</td>
										<td class="num py-1 break-all whitespace-pre-wrap">{show(v)}</td>
									</tr>
								{/each}
								<tr class="border-t border-border/50 align-top">
									<td class="num py-1 pe-2 text-muted-foreground">span id</td>
									<td class="num py-1">{current.span_id}</td>
								</tr>
								<tr class="border-t border-border/50 align-top">
									<td class="num py-1 pe-2 text-muted-foreground">scope</td>
									<td class="num py-1 break-all">{current.scope}</td>
								</tr>
							</tbody>
						</table>
					</div>
				</Panel>
				{#if spanLogs.length}
					<Panel title="Logs in this span">
						{#each spanLogs as l (l.id)}
							<div class="flex gap-2 py-0.5">
								<Status status={l.severity} />
								<span class="num break-words whitespace-pre-wrap">{l.body}</span>
							</div>
						{/each}
					</Panel>
				{/if}
			{/if}
			{#if looseLogs.length}
				<Panel title="Other logs in this trace">
					{#each looseLogs as l (l.id)}
						<div class="flex gap-2 py-0.5">
							<span class="num text-muted-foreground">+{ms(l.time - t0)}</span>
							<Status status={l.severity} />
							<span class="num break-words whitespace-pre-wrap">{l.body}</span>
						</div>
					{/each}
				</Panel>
			{/if}
		</div>
	</div>
{:else if !loaded}
	<p class="text-muted-foreground">Loading…</p>
{/if}
