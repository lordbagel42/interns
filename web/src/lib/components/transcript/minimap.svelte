<script lang="ts">
import ChevronRightIcon from "@lucide/svelte/icons/chevron-right";
import {
	visibleWaterfallRows,
	Waterfall,
	WaterfallBar,
	type WaterfallData,
	WaterfallIndicator,
	WaterfallRow,
	WaterfallRowHeader,
} from "@ui-sdk/svelte/waterfall";
import { clock, type Row, type ToolStep, toolName } from "$lib/transcript.js";
import { reveal } from "$lib/view.svelte.js";

let {
	rows,
	handIn,
	start,
	end,
	name,
}: { rows: Row[]; handIn: ToolStep | null; start: number; end: number; name: string } = $props();

// One span per row on the page; a run's span holds its steps. Times are relative to the hire.
const parents = $derived(
	new Map(rows.flatMap((r) => (r.type === "run" ? r.steps.map((s) => [s.id, r.id] as const) : []))),
);
const kinds = $derived(
	new Map<string, string>([
		...rows.map((r) => [r.id, r.type] as const),
		...rows.flatMap((r) =>
			r.type === "run"
				? r.steps.map((s) => [s.id, s.kind === "tool" ? (s.status === "error" ? "error" : "tool") : "thought"] as const)
				: [],
		),
		...(handIn ? [[handIn.id, "handin"] as const] : []),
	]),
);
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
const items: WaterfallData = $derived([
	...rows.map((r) => {
		const at = r.type === "run" ? r.start : r.step.at;
		const tools = r.type === "run" ? r.steps.filter((s) => s.kind === "tool").length : 0;
		const label =
			r.type === "run"
				? tools
					? count(tools, "tool")
					: count(r.steps.length, "thought")
				: r.type === "said"
					? `${name} said`
					: r.type === "post"
						? r.tag.replace(/^./, (c) => c.toUpperCase()).replace(/ for$/, "")
						: `${r.reply.who} ${r.reply.team ? "messaged the team" : "replied"}`;
		return {
			value: r.id,
			label,
			start: at - start,
			duration: Math.max(r.type === "run" ? r.end - r.start : 0, 1),
			...(r.type === "run" && r.steps.length > 1
				? {
						children: r.steps.map((s) => ({
							value: s.id,
							label: s.kind === "tool" ? toolName(s.name) : "Thought",
							start: s.at - start,
							duration: Math.max(s.kind === "tool" ? (s.durationMs ?? end - s.at) : 0, 1),
						})),
					}
				: {}),
		};
	}),
	...(handIn ? [{ value: handIn.id, label: "Handed in", start: handIn.at - start, duration: 1 }] : []),
]);
let expanded: string[] = $state([]);
const visible = $derived(visibleWaterfallRows(items, expanded));
</script>

<div class="flex flex-col gap-3">
	<div class="flex items-baseline justify-between text-xs text-muted-foreground">
		<span class="font-medium text-foreground">Timeline</span>
		<span class="font-mono tabular-nums">{clock(end - start)}</span>
	</div>
	<Waterfall
		aria-label="Shift timeline"
		{items}
		range={[0, Math.max(end - start, 1)]}
		bind:expanded
		onValueChange={(value) => value && reveal(value, parents.get(value))}
		class="minimap flex flex-col"
	>
		{#each visible as row (row.item.value)}
			<WaterfallRow value={row.item.value} data-kind={kinds.get(row.item.value)}>
				<WaterfallRowHeader>
					{#if row.item.children}
						<WaterfallIndicator><ChevronRightIcon class="size-3" /></WaterfallIndicator>
					{:else}
						<span class="size-3 shrink-0"></span>
					{/if}
					<span class="truncate">{row.item.label}</span>
				</WaterfallRowHeader>
				<WaterfallBar />
			</WaterfallRow>
		{/each}
	</Waterfall>
</div>

<style>
	:global(.minimap [data-slot="waterfall-row"]) {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 26px;
		padding-inline: 6px;
		border-radius: 6px;
		cursor: pointer;
		outline: none;
		font-size: 12px;
		color: var(--muted-foreground);
	}
	:global(.minimap [data-slot="waterfall-row"]:hover),
	:global(.minimap [data-slot="waterfall-row"]:focus-visible),
	:global(.minimap [data-slot="waterfall-row"][data-selected]) {
		background: var(--muted);
		color: var(--foreground);
	}
	:global(.minimap [data-slot="waterfall-row-header"]) {
		display: flex;
		align-items: center;
		gap: 4px;
		min-width: 0;
		flex: 1;
		padding-inline-start: calc((var(--waterfall-level, 1) - 1) * 14px);
	}
	:global(.minimap [data-slot="waterfall-indicator"]) {
		display: grid;
		place-items: center;
		transition: transform 0.15s;
	}
	:global(.minimap [data-slot="waterfall-indicator"][data-expanded]) {
		transform: rotate(90deg);
	}
	:global(.minimap [data-slot="waterfall-bar"]) {
		position: relative;
		flex: none;
		width: 110px;
		height: 100%;
	}
	:global(.minimap [data-slot="waterfall-bar"]::before) {
		content: "";
		position: absolute;
		inset-block: 9px;
		left: var(--waterfall-start);
		width: max(var(--waterfall-size), 3px);
		border-radius: 3px;
		background: color-mix(in oklch, var(--muted-foreground) 45%, transparent);
	}
	:global(.minimap [data-kind="said"] [data-slot="waterfall-bar"]::before),
	:global(.minimap [data-kind="post"] [data-slot="waterfall-bar"]::before),
	:global(.minimap [data-kind="reply"] [data-slot="waterfall-bar"]::before),
	:global(.minimap [data-kind="handin"] [data-slot="waterfall-bar"]::before) {
		background: var(--brand);
	}
	:global(.minimap [data-kind="error"] [data-slot="waterfall-bar"]::before) {
		background: var(--destructive);
	}
</style>
