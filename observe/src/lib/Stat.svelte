<script lang="ts">
interface Props {
	label: string;
	value: string;
	hint?: string;
	tone?: "bad" | "ok" | undefined;
}

let { label, value, hint, tone }: Props = $props();
</script>

<div class="rounded-lg border border-border bg-panel px-3.5 py-3">
	<div class="text-muted-foreground">{label}</div>
	<div class="num mt-1 text-xl {tone === 'bad' ? 'text-bad' : tone === 'ok' ? 'text-ok' : ''}">{value}</div>
	{#if hint}<div class="mt-0.5 text-[11px] text-muted-foreground">{hint}</div>{/if}
</div>
