<script lang="ts">
import type { Member } from "$lib/transcript.js";
import { cn } from "$lib/utils.js";

let { member, class: className }: { member: Pick<Member, "portrait" | "status"> | undefined; class?: string } =
	$props();
</script>

<!-- A teammate's portrait, with a green dot while they are on the clock. -->
<span class={cn("relative inline-flex size-8 shrink-0", className)}>
	{#if member}
		<img src={member.portrait} alt="" class="size-full rounded-lg bg-muted ring-1 ring-foreground/10" />
		{#if member.status === "working"}
			<span class="absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full bg-emerald-400 ring-2 ring-card"></span>
		{/if}
	{:else}
		<span class="size-full rounded-lg bg-muted ring-1 ring-border"></span>
	{/if}
</span>
