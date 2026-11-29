<script lang="ts" module>
export type CodeLine = { text: string; kind?: "cmd" | "add" | "del" | "dim" };
</script>

<script lang="ts">
	import type { Component } from "svelte";
	import * as CodeBlock from "$lib/components/ui/code-block/index.js";
	import { cn } from "$lib/utils.js";

	let {
		lines,
		title,
		icon: Icon,
		meta,
		max = 14,
		variant = "default",
	}: {
		lines: CodeLine[];
		title?: string;
		icon?: Component;
		meta?: string;
		max?: number;
		variant?: "default" | "destructive";
	} = $props();

	let all = $state(false);
	const shown = $derived(all ? lines : lines.slice(0, max));
	const hidden = $derived(lines.length - shown.length);

	const tone: Record<string, string> = {
		cmd: "text-foreground",
		add: "bg-emerald-500/10 text-emerald-300 before:content-['+'] before:mr-2 before:text-emerald-500/70",
		del: "bg-red-500/10 text-red-300 before:content-['−'] before:mr-2 before:text-red-500/70",
		dim: "text-muted-foreground",
	};
</script>

<CodeBlock.Root size="sm" {variant} class="bg-black/40 dark:bg-black/40">
	{#if title}
		<CodeBlock.Header class="flex items-center gap-2 border-b px-2.5 py-1.5">
			<CodeBlock.Title class="flex min-w-0 items-center gap-1.5 font-mono text-xs text-muted-foreground">
				{#if Icon}<Icon class="size-3.5 shrink-0" />{/if}
				<span class="truncate">{title}</span>
			</CodeBlock.Title>
			{#if meta}<span class="ml-auto shrink-0 text-xs text-muted-foreground/70 tabular-nums">{meta}</span>{/if}
		</CodeBlock.Header>
	{/if}
	<CodeBlock.Content wrap class="max-h-[28rem] text-[12px] leading-[1.6]">
		{#each shown as line, i (i)}
			<CodeBlock.Line
				code={line.text}
				class={cn("whitespace-pre-wrap [overflow-wrap:anywhere]", line.kind && tone[line.kind], variant === "destructive" && "text-destructive")}
			/>
		{/each}
	</CodeBlock.Content>
	{#if hidden > 0 || (all && lines.length > max)}
		<button
			type="button"
			class="border-t px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/40 hover:text-foreground"
			onclick={() => (all = !all)}
		>
			{all ? "Show less" : `Show ${hidden} more line${hidden === 1 ? "" : "s"}`}
		</button>
	{/if}
</CodeBlock.Root>
