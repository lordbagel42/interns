<script lang="ts">
import type { Snippet } from "svelte";
import * as Bubble from "$lib/components/ui/bubble/index.js";
import * as Message from "$lib/components/ui/message/index.js";
import { mrkdwn } from "$lib/mrkdwn.js";
import { clock, initials, tod } from "$lib/transcript.js";
import { cn } from "$lib/utils.js";

let {
	id,
	who,
	text,
	at,
	start,
	person = false,
	intern = false,
	tag,
	children,
}: {
	id: string;
	who: string;
	text: string;
	at: number;
	start: number;
	/** Someone in Slack, shown on the right. */
	person?: boolean;
	/** The intern, in the accent color. */
	intern?: boolean;
	tag?: string;
	children?: Snippet;
} = $props();
</script>

<Message.Root id={`row-${id}`} align={person ? "end" : "start"} class="scroll-mt-24 gap-3">
	<Message.Avatar
		class={cn(
			"size-8 self-start text-[11px] font-semibold",
			intern ? "bg-brand/15 text-brand ring-1 ring-brand/30" : "bg-muted text-muted-foreground ring-1 ring-border",
		)}
	>
		{initials(who)}
	</Message.Avatar>
	<Message.Content class="gap-1.5">
		<Message.Header class="gap-2 px-0 group-data-[align=end]/message:flex-row-reverse">
			<span class="text-foreground">{who}</span>
			{#if tag}<span class="font-normal text-muted-foreground">{tag}</span>{/if}
			<time class="font-mono font-normal text-muted-foreground/60 tabular-nums" title={tod(at)}>
				{clock(at - start)}
			</time>
		</Message.Header>
		<Bubble.Root variant={person ? "muted" : intern ? "outline" : "ghost"} align={person ? "end" : "start"} class="max-w-[85%]">
			<Bubble.Content class="text-[14px] leading-relaxed whitespace-pre-wrap">
				<!-- eslint-disable-next-line svelte/no-at-html-tags -- mrkdwn() escapes its input. -->
				{@html mrkdwn(text)}
			</Bubble.Content>
		</Bubble.Root>
		{@render children?.()}
	</Message.Content>
</Message.Root>
