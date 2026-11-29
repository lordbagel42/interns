<script lang="ts">
import BrainIcon from "@lucide/svelte/icons/brain";
import * as Trace from "$lib/components/ui/trace/index.js";
import type { TextStep } from "$lib/transcript.js";
import { view } from "$lib/view.svelte.js";

let { step }: { step: TextStep } = $props();

const preview = $derived(step.text.replace(/\s+/g, " ").trim());
const words = $derived(step.text.split(/\s+/).filter(Boolean).length);
</script>

<Trace.Collapsible
	open={view.open[step.id] ?? false}
	onOpenChange={(o) => (view.open[step.id] = o)}
	id={`row-${step.id}`}
	class="scroll-mt-24"
>
	<Trace.CollapsibleTrigger>
		<Trace.Line>
			<Trace.Icon><BrainIcon /></Trace.Icon>
			<Trace.Title>
				Thought
				<span class="text-muted-foreground/60">· {preview}</span>
			</Trace.Title>
			<Trace.Description class="text-xs">{words} words</Trace.Description>
		</Trace.Line>
	</Trace.CollapsibleTrigger>
	<Trace.CollapsibleContent class="max-w-prose text-[13.5px] leading-relaxed whitespace-pre-wrap text-muted-foreground">
		{step.text}
	</Trace.CollapsibleContent>
</Trace.Collapsible>
