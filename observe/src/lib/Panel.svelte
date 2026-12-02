<script lang="ts">
import type { Snippet } from "svelte";

interface Props {
	title?: string;
	aside?: Snippet;
	children: Snippet;
	flush?: boolean;
}

let { title, aside, children, flush = false }: Props = $props();
</script>

<section class="rounded-lg border border-border bg-panel">
	{#if title || aside}
		<header class="flex min-h-10 items-center gap-3 border-b border-border px-3.5">
			{#if title}<h2 class="font-medium">{title}</h2>{/if}
			{#if aside}<div class="ms-auto flex items-center gap-2 text-muted-foreground">{@render aside()}</div>{/if}
		</header>
	{/if}
	<div class={flush ? "" : "p-3.5"}>{@render children()}</div>
</section>
