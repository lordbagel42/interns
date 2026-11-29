<script lang="ts">
import LayersIcon from "@lucide/svelte/icons/layers";
import * as Trace from "$lib/components/ui/trace/index.js";
import { dur, type Row, runSummary } from "$lib/transcript.js";
import { view } from "$lib/view.svelte.js";
import Thought from "./thought.svelte";
import ToolCall from "./tool-call.svelte";

let { run, live }: { run: Extract<Row, { type: "run" }>; live: boolean } = $props();

const running = $derived(run.steps.some((s) => s.kind === "tool" && s.status === "running"));
const failures = $derived(run.steps.filter((s) => s.kind === "tool" && s.status === "error").length);
// The run the intern is in right now stays open; the reader's click wins after that.
const open = $derived(view.open[run.id] ?? live);
</script>

{#snippet step(s: (typeof run.steps)[number])}
	{#if s.kind === "tool"}
		<ToolCall step={s} />
	{:else}
		<Thought step={s} />
	{/if}
{/snippet}

<Trace.Root id={`row-${run.id}`} class="scroll-mt-24">
	{#if run.steps.length === 1}
		{@render step(run.steps[0] as (typeof run.steps)[number])}
	{:else}
		<Trace.Collapsible {open} onOpenChange={(o) => (view.open[run.id] = o)}>
			<Trace.CollapsibleTrigger>
				<Trace.Line status={running ? "running" : undefined}>
					<Trace.Icon><LayersIcon /></Trace.Icon>
					<Trace.Title class="text-foreground/90">{runSummary(run.steps)}</Trace.Title>
					{#if failures}<Trace.Description class="text-destructive/80">{failures} failed</Trace.Description>{/if}
					<Trace.Description class="font-mono text-xs">{dur(run.end - run.start)}</Trace.Description>
				</Trace.Line>
			</Trace.CollapsibleTrigger>
			<Trace.CollapsibleContent>
				<Trace.Root class="gap-2.5 py-1">
					{#each run.steps as s (s.id)}
						{@render step(s)}
					{/each}
				</Trace.Root>
			</Trace.CollapsibleContent>
		</Trace.Collapsible>
	{/if}
</Trace.Root>
