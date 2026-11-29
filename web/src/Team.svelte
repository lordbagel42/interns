<script lang="ts">
import ArrowUpRightIcon from "@lucide/svelte/icons/arrow-up-right";
import IdCardIcon from "@lucide/svelte/icons/id-card";
import MessagesSquareIcon from "@lucide/svelte/icons/messages-square";
import UsersIcon from "@lucide/svelte/icons/users";
import { onMount } from "svelte";
import Avatar from "$lib/components/transcript/team-avatar.svelte";
import { Badge } from "$lib/components/ui/badge/index.js";
import * as Card from "$lib/components/ui/card/index.js";
import * as Empty from "$lib/components/ui/empty/index.js";
import { Skeleton } from "$lib/components/ui/skeleton/index.js";
import { mrkdwn } from "$lib/mrkdwn.js";
import {
	type BoardTask,
	COLUMNS,
	clock,
	dur,
	holding,
	parseAssignment,
	type Transcript,
	tod,
} from "$lib/transcript.js";

/** Any teammate's transcript key opens the board; it then follows the coordinator's, whose first step is the task. */
let key = $state(location.pathname.split("/").filter(Boolean).pop() ?? "");
let data = $state<Transcript | null>(null);
let missing = $state(false);
let solo = $state(false);
let offline = $state(false);
let now = $state(Date.now());

const team = $derived(data?.team ?? null);
const coordinator = $derived(team?.members.find((m) => m.coordinator) ?? team?.members[0]);
const byNumber = $derived(new Map((team?.members ?? []).map((m) => [m.number, m])));
const working = $derived((team?.members ?? []).some((m) => m.status === "working"));
const task = $derived.by(() => {
	const first = data?.steps[0];
	return data?.intern.number === coordinator?.number && first?.kind === "input"
		? parseAssignment(first.text)?.task
		: null;
});
const columns = $derived(
	COLUMNS.map((c) => ({ ...c, tasks: (team?.tasks ?? []).filter((t) => c.states.includes(t.state)) })).filter(
		(c) => c.label !== "Dropped" || c.tasks.length,
	),
);
const done = $derived((team?.tasks ?? []).filter((t) => t.state === "completed").length);

async function poll() {
	let res: Response | null = null;
	try {
		res = await fetch(`/api/interns/${encodeURIComponent(key)}`, { cache: "no-store" });
	} catch {}
	if (res?.status === 404) {
		missing = true;
		return;
	}
	offline = !res?.ok;
	if (res?.ok) {
		const next = (await res.json()) as Transcript;
		if (!next.team) {
			solo = true;
			data = next;
			return;
		}
		const lead = next.team.members.find((m) => m.coordinator);
		data = next;
		now = Date.now();
		document.title = `${lead?.name ?? next.intern.name}'s team · Disposable Interns`;
		if (lead && lead.key !== key) {
			key = lead.key;
			return poll();
		}
	}
	if (!data || working) setTimeout(poll, 3000);
}

onMount(() => {
	poll();
	const t = setInterval(() => {
		if (working) now = Date.now();
	}, 1000);
	return () => clearInterval(t);
});

const STATE_NOTE: Partial<Record<BoardTask["state"], string>> = {
	waiting: "Waiting",
	blocked: "Blocked",
	failed: "Failed",
	canceled: "Canceled",
};
</script>

{#snippet taskCard(t: BoardTask)}
	{@const holder = t.holder === null ? undefined : byNumber.get(t.holder)}
	<li class="flex flex-col gap-2.5 rounded-lg border bg-card p-3">
		<div class="flex items-start gap-2">
			<p class="min-w-0 flex-1 text-sm leading-snug text-pretty">{t.text}</p>
			<span class="font-mono text-[11px] text-muted-foreground/70">#{t.id}</span>
		</div>
		{#if t.result}
			<p class="border-l-2 border-emerald-500/40 pl-2.5 text-xs leading-relaxed text-muted-foreground text-pretty">{t.result}</p>
		{/if}
		{#if t.reason}
			<p class="border-l-2 border-destructive/40 pl-2.5 text-xs leading-relaxed text-muted-foreground text-pretty">{t.reason}</p>
		{/if}
		<div class="flex items-center gap-2 text-xs text-muted-foreground">
			{#if holder}
				<Avatar member={holder} class="size-5 [&_img]:rounded-md" />
				<span class="truncate">{holder.name}</span>
			{:else if t.state !== "completed"}
				<span class="text-muted-foreground/70">Unclaimed</span>
			{/if}
			{#if STATE_NOTE[t.state]}
				<Badge variant="outline" class="ml-auto h-4.5 px-1.5 text-[10px]">{STATE_NOTE[t.state]}</Badge>
			{:else}
				<span class="ml-auto font-mono tabular-nums text-muted-foreground/60" title={tod(t.at)}>{tod(t.at)}</span>
			{/if}
		</div>
	</li>
{/snippet}

<div class="min-h-dvh">
	<header class="sticky top-0 z-20 border-b bg-background/80 backdrop-blur-md">
		<div class="mx-auto flex h-14 max-w-6xl items-center gap-3 px-4 sm:px-6">
			<a href="/" class="flex items-center gap-2 text-sm font-medium">
				<span class="grid size-6 place-items-center rounded-md bg-foreground text-background"><IdCardIcon class="size-3.5" /></span>
				Disposable Interns
			</a>
			<span class="text-muted-foreground/40">/</span>
			<span class="truncate text-sm text-muted-foreground">{coordinator ? `${coordinator.name}'s team` : "Team board"}</span>
			<div class="ml-auto flex items-center gap-3 text-xs">
				{#if offline}<span class="text-amber-400">Reconnecting…</span>{/if}
				{#if team}
					<span class="flex items-center gap-2 text-muted-foreground">
						{#if working}<span class="size-1.5 animate-pulse rounded-full bg-emerald-400"></span>Live{:else}Finished{/if}
					</span>
				{/if}
			</div>
		</div>
	</header>

	{#if missing || solo}
		<Empty.Root class="min-h-[70dvh]">
			<Empty.Header>
				<Empty.Media variant="icon"><UsersIcon /></Empty.Media>
				<Empty.Title>{solo ? "This intern worked alone" : "No team at this address"}</Empty.Title>
				<Empty.Description>
					{#if solo && data}
						{data.intern.name} had no teammates, so there is no team board. <a href={`/interns/${key}`} class="underline underline-offset-4">Read their transcript</a>.
					{:else}
						HR has no team at this address. The link may be mistyped.
					{/if}
				</Empty.Description>
			</Empty.Header>
		</Empty.Root>
	{:else if !team || !coordinator}
		<div class="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-10 sm:px-6">
			<Skeleton class="h-10 w-2/3" />
			<div class="grid gap-4 sm:grid-cols-3">{#each [0, 1, 2] as k (k)}<Skeleton class="h-20 rounded-xl" />{/each}</div>
			<div class="grid gap-4 md:grid-cols-3">{#each [0, 1, 2] as k (k)}<Skeleton class="h-64 rounded-xl" />{/each}</div>
		</div>
	{:else}
		<main class="mx-auto flex max-w-6xl flex-col gap-8 px-4 py-8 sm:px-6 sm:py-10">
			<section class="flex flex-col gap-2">
				<p class="text-xs text-muted-foreground">
					Team of {team.members.length} · coordinated by {coordinator.name}
				</p>
				<h1 class="max-w-3xl text-2xl font-semibold tracking-tight text-balance sm:text-3xl">
					{task ?? coordinator.jobTitle ?? `${coordinator.name}'s team`}
				</h1>
				{#if team.tasks.length}
					<div class="mt-2 flex max-w-md items-center gap-3">
						<div class="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
							<div class="h-full rounded-full bg-emerald-400 transition-[width] duration-500" style={`width:${(done / team.tasks.length) * 100}%`}></div>
						</div>
						<span class="font-mono text-xs text-muted-foreground tabular-nums">{done}/{team.tasks.length} done</span>
					</div>
				{/if}
			</section>

			<ul class="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
				{#each team.members as m (m.number)}
					{@const held = holding(team, m.number)}
					<li>
						<a href={`/interns/${m.key}`} class="group flex h-full items-start gap-3 rounded-xl border p-4 transition-colors hover:bg-muted/30">
							<Avatar member={m} class="size-10" />
							<div class="min-w-0 flex-1">
								<div class="flex items-center gap-2">
									<span class="truncate font-medium">{m.name}</span>
									{#if m.coordinator}<Badge variant="outline" class="h-4.5 px-1.5 text-[10px]">Coordinator</Badge>{/if}
									<ArrowUpRightIcon class="ml-auto size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
								</div>
								<div class="mt-0.5 flex items-center gap-1.5 font-mono text-xs text-muted-foreground tabular-nums">
									#{m.number.toLocaleString("en-US")} ·
									{#if m.status === "working"}
										<span class="text-emerald-400">{clock(now - (m.clockedInAt ?? now))}</span>
									{:else}
										{m.status === "retired" ? "retired" : "fired"} after {dur(m.tenureMs)}
									{/if}
								</div>
								<p class="mt-2 line-clamp-2 text-xs text-muted-foreground text-pretty">
									{#if held}<span class="text-foreground/80">Working on</span> {held.text}{:else if m.status === "working"}Between tasks{:else}{m.jobTitle ?? "Handed in"}{/if}
								</p>
							</div>
						</a>
					</li>
				{/each}
			</ul>

			<div class="grid gap-8 lg:grid-cols-[minmax(0,1fr)_340px]">
				<section class="flex min-w-0 flex-col gap-3">
					<h2 class="text-sm font-medium">Tasks <span class="text-muted-foreground">· {team.tasks.length}</span></h2>
					{#if !team.tasks.length}
						<Empty.Root class="rounded-xl border border-dashed py-14">
							<Empty.Header>
								<Empty.Title>No tasks yet</Empty.Title>
								<Empty.Description>{coordinator.name} puts each part of the job here before hiring someone for it.</Empty.Description>
							</Empty.Header>
						</Empty.Root>
					{:else}
						<div class={["grid gap-4", columns.length === 4 ? "md:grid-cols-2 xl:grid-cols-4" : "md:grid-cols-3"]}>
							{#each columns as c (c.label)}
								<div class="flex min-w-0 flex-col gap-2 rounded-xl bg-muted/20 p-2">
									<div class="flex items-center justify-between px-1.5 pt-1 text-xs">
										<span class="font-medium">{c.label}</span>
										<span class="font-mono text-muted-foreground tabular-nums">{c.tasks.length}</span>
									</div>
									<ul class="flex flex-col gap-2">
										{#each c.tasks as t (t.id)}{@render taskCard(t)}{:else}
											<li class="rounded-lg border border-dashed px-3 py-6 text-center text-xs text-muted-foreground/70">Nothing here</li>
										{/each}
									</ul>
								</div>
							{/each}
						</div>
					{/if}
				</section>

				<section class="flex min-w-0 flex-col gap-3">
					<h2 class="text-sm font-medium">Team chat <span class="text-muted-foreground">· {team.messages.length}</span></h2>
					<Card.Root class="gap-0 py-0">
						{#if !team.messages.length}
							<div class="flex flex-col items-center gap-2 px-6 py-12 text-center text-xs text-muted-foreground">
								<MessagesSquareIcon class="size-4" />
								Nobody has said anything on the board yet.
							</div>
						{:else}
							<ol class="flex max-h-[70dvh] flex-col gap-4 overflow-y-auto p-4">
								{#each team.messages as msg (msg.id)}
									{@const who = msg.from === null ? undefined : byNumber.get(msg.from)}
									<li class="flex gap-2.5">
										<Avatar member={who} class="size-7" />
										<div class="min-w-0 flex-1">
											<div class="flex items-baseline gap-2 text-xs">
												<span class="font-medium">{who?.name ?? "Someone"}</span>
												<time class="font-mono text-muted-foreground/60 tabular-nums">{tod(msg.at)}</time>
											</div>
											<!-- eslint-disable-next-line svelte/no-at-html-tags -- mrkdwn() escapes its input. -->
											<p class="mt-0.5 text-[13px] leading-relaxed break-words whitespace-pre-wrap text-foreground/90">{@html mrkdwn(msg.text)}</p>
										</div>
									</li>
								{/each}
							</ol>
						{/if}
					</Card.Root>
				</section>
			</div>
		</main>
	{/if}
</div>
