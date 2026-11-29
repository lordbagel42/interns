<script lang="ts">
import { Badge } from "$lib/components/ui/badge/index.js";
import * as Card from "$lib/components/ui/card/index.js";
import {
	type Assignment,
	args,
	clock,
	compact,
	day,
	type Intern,
	initials,
	money,
	type ToolStep,
	type Totals,
	tod,
} from "$lib/transcript.js";

let {
	intern,
	assignment,
	start,
	end,
	handIn,
	totals,
}: {
	intern: Intern;
	assignment: Assignment | null;
	start: number;
	end: number;
	handIn: ToolStep | null;
	totals: Totals;
} = $props();

const working = $derived(intern.status === "working");
const mood = $derived(handIn ? String(args(handIn).mood ?? "") : "");
const outcome = $derived(
	working
		? { label: "On the clock", tone: "border-brand/40 bg-brand/10 text-brand" }
		: intern.status === "retired"
			? { label: "Retired", tone: "border-border bg-muted text-muted-foreground" }
			: !handIn
				? { label: "Fired · no hand-in", tone: "border-destructive/40 bg-destructive/10 text-destructive" }
				: mood === "failed"
					? { label: "Fired · gave up", tone: "border-destructive/40 bg-destructive/10 text-destructive" }
					: { label: "Fired · handed in", tone: "border-emerald-500/30 bg-emerald-500/10 text-emerald-400" },
);
</script>

{#snippet stat(label: string, value: string, mono = false, title = "", wide = false)}
	<div class={["flex min-w-0 flex-col gap-1", wide && "col-span-2"]}>
		<dt class="text-xs text-muted-foreground">{label}</dt>
		<dd class={["truncate text-sm text-foreground", mono && "font-mono tabular-nums"]} {title}>{value}</dd>
	</div>
{/snippet}

<Card.Root class="gap-0 overflow-hidden py-0">
	<div class="flex flex-col gap-5 p-5 sm:p-6">
		<div class="flex items-start gap-4">
			<div
				class="grid size-12 shrink-0 place-items-center rounded-xl bg-brand/15 text-base font-semibold text-brand ring-1 ring-brand/30"
			>
				{initials(intern.name)}
			</div>
			<div class="min-w-0 flex-1">
				<div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
					<h1 class="text-2xl font-semibold tracking-tight">{intern.name}</h1>
					<Badge variant="outline" class={["h-6 gap-1.5 px-2.5", outcome.tone]}>
						{#if working}<span class="relative flex size-1.5"
								><span class="absolute inline-flex size-full animate-ping rounded-full bg-brand opacity-75"></span><span
									class="relative inline-flex size-1.5 rounded-full bg-brand"
								></span></span
							>{/if}
						{outcome.label}
					</Badge>
				</div>
				<p class="mt-1 text-sm text-muted-foreground">
					<span class="font-mono text-foreground/80">Intern #{intern.number.toLocaleString("en-US")}</span>
					· {intern.school}
				</p>
			</div>
		</div>

		{#if assignment || intern.jobTitle}
			<div class="flex flex-col gap-1.5">
				<div class="text-xs text-muted-foreground">Task</div>
				<p class="text-[15px] leading-relaxed text-foreground">{assignment?.task ?? intern.jobTitle}</p>
			</div>
		{/if}
	</div>

	<dl class="grid grid-cols-2 gap-x-6 gap-y-4 border-t bg-muted/20 px-5 py-4 sm:grid-cols-4 sm:px-6">
		{@render stat("Hired", start ? tod(start) : "—", false, start ? day(start) : "")}
		{@render stat(working ? "Fired" : intern.status === "retired" ? "Retired" : "Fired", working ? "Not yet" : end ? tod(end) : "—", false, end ? day(end) : "")}
		{@render stat(working ? "On the clock" : "Worked", start ? clock(end - start) : "—", true)}
		{@render stat("Tokens", totals.tokens ? compact(totals.tokens) : "—", true)}
		{@render stat(
			"Speed",
			totals.speed === null ? "—" : `${totals.speed.toFixed(1)} tok/s`,
			true,
			totals.last === null ? "" : `Output tokens per second of model response time. Last turn: ${totals.last.toFixed(1)} tok/s`,
		)}
		{@render stat("Cost", totals.tokens ? money(totals.cost) : "—", true)}
		{@render stat("Model", totals.models.join(", ") || "—", false, totals.models.join(", "), true)}
	</dl>
</Card.Root>
