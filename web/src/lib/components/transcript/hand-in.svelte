<script lang="ts">
import CircleCheckIcon from "@lucide/svelte/icons/circle-check";
import CircleXIcon from "@lucide/svelte/icons/circle-x";
import * as Card from "$lib/components/ui/card/index.js";
import { mrkdwn } from "$lib/mrkdwn.js";
import { args, type Intern, initials, type ToolStep, tod } from "$lib/transcript.js";

let { step, intern }: { step: ToolStep; intern: Intern } = $props();

const MOOD: Record<string, [string, string]> = {
	smug: ["😏", "smug"],
	fine: ["🙂", "fine"],
	panicking: ["😰", "panicking"],
	failed: ["💀", "defeated"],
};
const a = $derived(args(step));
const mood = $derived(MOOD[String(a.mood)] ?? (MOOD.fine as [string, string]));
const failed = $derived(a.mood === "failed");
const title = $derived(String(a.job_title || intern.jobTitle || "Handed in their work"));
</script>

<Card.Root id={`row-${step.id}`} class="scroll-mt-24 gap-0 overflow-hidden py-0">
	<div class="flex flex-col gap-3 p-5 sm:p-6">
		<div class={["flex items-center gap-2 text-xs font-medium", failed ? "text-destructive" : "text-emerald-400"]}>
			{#if failed}<CircleXIcon class="size-4" />Gave up{:else}<CircleCheckIcon class="size-4" />Handed in{/if}
			<span class="ml-auto font-normal text-muted-foreground tabular-nums">{tod(step.at)}</span>
		</div>
		<h2 class="text-xl font-semibold tracking-tight">{title}</h2>
		<div class="text-[15px] leading-relaxed whitespace-pre-wrap text-foreground/90">
			<!-- mrkdwn() escapes its input. -->
			{@html mrkdwn(String(a.result ?? "").trim())}
		</div>
	</div>
	{#if a.last_words}
		<div class="flex items-center gap-4 border-t bg-muted/20 px-5 py-4 sm:px-6">
			<div class="grid size-10 shrink-0 place-items-center rounded-xl bg-muted text-xl ring-1 ring-border" title={mood[1]}>
				{mood[0]}
			</div>
			<div class="min-w-0">
				<p class="text-[15px] text-foreground italic">“{a.last_words}”</p>
				<p class="mt-0.5 text-xs text-muted-foreground">
					{intern.name}'s last words on the way out · feeling {mood[1]}
				</p>
			</div>
			<div class="ml-auto hidden size-8 shrink-0 place-items-center rounded-full bg-brand/15 text-[11px] font-semibold text-brand ring-1 ring-brand/30 sm:grid">
				{initials(intern.name)}
			</div>
		</div>
	{/if}
</Card.Root>
