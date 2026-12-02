<script lang="ts">
import { clock, when } from "./state.svelte.ts";

export type Series = { key: string; label: string; color: string; type: "bar" | "line" };
type Point = { t: number } & Record<string, number | undefined>;

interface Props {
	points: Point[];
	series: Series[];
	step: number;
	from: number;
	height?: number;
	format?: (v: number) => string;
	label: string;
}

let { points, series, step, from, height = 140, format = (v) => String(Math.round(v)), label }: Props = $props();

let width = $state(600);
let hover: number | null = $state(null);

const pad = { top: 8, right: 8, bottom: 18, left: 48 };
// The server splits every range into 60 buckets.
const slots = 60;
const bars = $derived(series.filter((s) => s.type === "bar"));
const lines = $derived(series.filter((s) => s.type === "line"));
const max = $derived(
	Math.max(
		1e-9,
		...points.map((p) => bars.reduce((sum, s) => sum + (p[s.key] ?? 0), 0)),
		...points.flatMap((p) => lines.map((s) => p[s.key] ?? 0)),
	),
);
const innerW = $derived(Math.max(10, width - pad.left - pad.right));
const innerH = $derived(height - pad.top - pad.bottom);
const slot = $derived(innerW / slots);
const x = (t: number) => pad.left + ((t - from) / step) * slot;
const y = (v: number) => pad.top + innerH - (v / max) * innerH;
const ticks = $derived([0, 0.5, 1].map((f) => f * max));
const labels = $derived([0, 0.25, 0.5, 0.75].map((f) => from + f * slots * step).map((t) => ({ t, x: x(t) })));
const path = (key: string) =>
	points
		.filter((p) => p[key] !== undefined)
		.map((p, i) => `${i ? "L" : "M"}${(x(p.t) + slot / 2).toFixed(1)},${y(p[key] ?? 0).toFixed(1)}`)
		.join("");
const hovered = $derived(hover === null ? undefined : points.find((p) => Math.round((p.t - from) / step) === hover));

const move = (event: PointerEvent) => {
	const rect = (event.currentTarget as SVGElement).getBoundingClientRect();
	const i = Math.floor((event.clientX - rect.left - pad.left) / slot);
	hover = i >= 0 && i < slots ? i : null;
};
</script>

<figure class="relative" bind:clientWidth={width}>
	<svg
		{width}
		{height}
		role="img"
		aria-label={label}
		class="block overflow-visible"
		onpointermove={move}
		onpointerleave={() => (hover = null)}
	>
		{#each ticks as tick (tick)}
			<line x1={pad.left} x2={width - pad.right} y1={y(tick)} y2={y(tick)} stroke="oklch(1 0 0 / 7%)" />
			<text x={pad.left - 6} y={y(tick) + 3} text-anchor="end" class="num fill-muted-foreground text-[10px]"
				>{format(tick)}</text
			>
		{/each}
		{#each labels as l (l.t)}
			<text x={l.x} y={height - 4} class="num fill-muted-foreground text-[10px]">{step >= 3_600_000 ? when(l.t) : clock(l.t)}</text>
		{/each}
		{#each points as p (p.t)}
			{@const left = x(p.t) + Math.min(1, slot * 0.1)}
			{@const w = Math.max(1, slot - Math.min(2, slot * 0.2))}
			{@const stack = bars.reduce<{ key: string; color: string; y0: number; y1: number }[]>((acc, s) => {
				const base = acc.at(-1)?.y1 ?? 0;
				acc.push({ key: s.key, color: s.color, y0: base, y1: base + (p[s.key] ?? 0) });
				return acc;
			}, [])}
			{#each stack as s (s.key)}
				{#if s.y1 > s.y0}
					<rect x={left} width={w} y={y(s.y1)} height={Math.max(1, y(s.y0) - y(s.y1))} fill={s.color} rx="1" />
				{/if}
			{/each}
		{/each}
		{#each lines as s (s.key)}
			<path d={path(s.key)} fill="none" stroke={s.color} stroke-width="1.5" stroke-linejoin="round" />
		{/each}
		{#if hover !== null}
			<rect x={pad.left + hover * slot} y={pad.top} width={slot} height={innerH} fill="oklch(1 0 0 / 6%)" />
		{/if}
	</svg>
	{#if hover !== null}
		{@const t = from + hover * step}
		<figcaption
			class="pointer-events-none absolute top-0 z-10 min-w-36 rounded-md border border-border bg-panel px-2.5 py-1.5 shadow-lg"
			style:left="{Math.min(width - 160, Math.max(0, pad.left + hover * slot + 12))}px"
		>
			<div class="num text-[11px] text-muted-foreground">{when(t)}</div>
			{#each series as s (s.key)}
				<div class="flex items-center justify-between gap-3">
					<span class="flex items-center gap-1.5"
						><span class="size-2 rounded-sm" style:background={s.color}></span>{s.label}</span
					>
					<span class="num">{hovered?.[s.key] === undefined ? "–" : format(hovered[s.key] ?? 0)}</span>
				</div>
			{/each}
		</figcaption>
	{/if}
</figure>
