<script lang="ts">
import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
import UsersIcon from "@lucide/svelte/icons/users";
import Avatar from "$lib/components/transcript/team-avatar.svelte";
import { Badge } from "$lib/components/ui/badge/index.js";
import * as Card from "$lib/components/ui/card/index.js";
import { holding, type Team } from "$lib/transcript.js";

let { team, current, viewKey }: { team: Team; current: number; viewKey: string } = $props();

const done = $derived(team.tasks.filter((t) => t.state === "completed").length);
</script>

<Card.Root class="gap-0 py-0">
	<div class="flex items-center gap-2 px-5 pt-4 pb-3 sm:px-6">
		<UsersIcon class="size-4 text-muted-foreground" />
		<h2 class="text-sm font-medium">Team <span class="text-muted-foreground">· {team.members.length} interns</span></h2>
		{#if team.tasks.length}
			<span class="ml-auto font-mono text-xs text-muted-foreground tabular-nums">{done}/{team.tasks.length} tasks done</span>
		{/if}
	</div>
	{#if team.tasks.length}
		<div class="mx-5 mb-1 h-1 overflow-hidden rounded-full bg-muted sm:mx-6">
			<div class="h-full rounded-full bg-emerald-400 transition-[width] duration-500" style={`width:${(done / team.tasks.length) * 100}%`}></div>
		</div>
	{/if}
	<ul class="flex flex-col py-2">
		{#each team.members as m (m.number)}
			{@const task = holding(team, m.number)}
			<li>
				<a
					href={`/interns/${m.key}`}
					aria-current={m.number === current ? "page" : undefined}
					class="flex items-center gap-3 px-5 py-2 transition-colors hover:bg-muted/40 aria-[current=page]:bg-muted/30 sm:px-6"
				>
					<Avatar member={m} class="size-8" />
					<div class="min-w-0 flex-1">
						<div class="flex items-center gap-2">
							<span class="truncate text-sm font-medium">{m.name}</span>
							{#if m.coordinator}<Badge variant="outline" class="h-4.5 px-1.5 text-[10px]">Coordinator</Badge>{/if}
							{#if m.number === current}<span class="text-xs text-muted-foreground">this transcript</span>{/if}
						</div>
						<div class="truncate text-xs text-muted-foreground">
							{#if task}Working on: {task.text}{:else if m.status === "working"}On the clock{:else}{m.jobTitle ?? "Done"}{/if}
						</div>
					</div>
				</a>
			</li>
		{/each}
	</ul>
	<a
		href={`/teams/${viewKey}`}
		class="flex items-center justify-between border-t bg-muted/20 px-5 py-3 text-sm text-muted-foreground transition-colors hover:text-foreground sm:px-6"
	>
		Open the team board
		<span class="flex items-center gap-1.5 font-mono text-xs tabular-nums">
			{team.tasks.length} tasks · {team.messages.length} messages <ArrowRightIcon class="size-3.5" />
		</span>
	</a>
</Card.Root>
