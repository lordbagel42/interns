<script lang="ts">
import ExternalLinkIcon from "@lucide/svelte/icons/external-link";
import IdCardIcon from "@lucide/svelte/icons/id-card";
import RepeatIcon from "@lucide/svelte/icons/repeat";
import TrophyIcon from "@lucide/svelte/icons/trophy";
import UsersIcon from "@lucide/svelte/icons/users";
import { onMount } from "svelte";
import { Badge } from "$lib/components/ui/badge/index.js";
import * as Card from "$lib/components/ui/card/index.js";
import * as Empty from "$lib/components/ui/empty/index.js";
import { Skeleton } from "$lib/components/ui/skeleton/index.js";
import { clock, day, dur } from "$lib/transcript.js";
import { type FormerIntern, MOODS, stats, teamNotes } from "$lib/wall.js";

let interns = $state<FormerIntern[] | null>(null);
let offline = $state(false);
let now = $state(Date.now());

const working = $derived((interns ?? []).filter((i) => i.status === "working"));
const former = $derived(
	(interns ?? []).filter((i) => i.status !== "working").sort((a, b) => (b.firedAt ?? 0) - (a.firedAt ?? 0)),
);
const s = $derived(stats(interns ?? []));
const teams = $derived(teamNotes(interns ?? []));

async function poll() {
	try {
		const res = await fetch("/api/wall", { cache: "no-store" });
		offline = !res.ok;
		if (res.ok) interns = (await res.json()) as FormerIntern[];
	} catch {
		offline = true;
	}
	now = Date.now();
}

onMount(() => {
	document.title = "Wall of Former Interns · Disposable Interns";
	poll();
	const p = setInterval(poll, 5000);
	const t = setInterval(() => {
		if (working.length) now = Date.now();
	}, 1000);
	return () => {
		clearInterval(p);
		clearInterval(t);
	};
});

const n = (x: number) => x.toLocaleString("en-US");
</script>

{#snippet stat(label: string, value: string, note = "", mono = true)}
	<div class="flex min-w-0 flex-col gap-1">
		<dt class="text-xs text-muted-foreground">{label}</dt>
		<dd class={["truncate text-xl text-foreground", mono && "font-mono tabular-nums"]}>{value}</dd>
		<dd class="truncate text-xs text-muted-foreground" title={note}>{note || "\u00a0"}</dd>
	</div>
{/snippet}

{#snippet avatar(i: FormerIntern)}
	<img src={i.portrait} alt="" class="size-11 shrink-0 rounded-xl bg-muted ring-1 ring-foreground/10" />
{/snippet}

<div class="min-h-dvh">
	<header class="sticky top-0 z-20 border-b bg-background/80 backdrop-blur-md">
		<div class="mx-auto flex h-14 max-w-6xl items-center gap-3 px-4 sm:px-6">
			<a href="/" class="flex items-center gap-2 text-sm font-medium">
				<span class="grid size-6 place-items-center rounded-md bg-foreground text-background"><IdCardIcon class="size-3.5" /></span>
				Disposable Interns
			</a>
			<span class="text-muted-foreground/40">/</span>
			<span class="truncate text-sm text-muted-foreground">Wall of Former Interns</span>
			{#if offline}<span class="ml-auto text-xs text-amber-400">Reconnecting…</span>{/if}
		</div>
	</header>

	<main class="mx-auto flex max-w-6xl flex-col gap-10 px-4 py-10 sm:px-6 sm:py-14">
		<section class="flex flex-col gap-2">
			<h1 class="text-3xl font-semibold tracking-tight sm:text-4xl">Wall of Former Interns</h1>
			<p class="max-w-xl text-[15px] text-muted-foreground">
				Every intern HR has hired. Each one did a single job, handed it in and was fired. Some were asked back.
			</p>
		</section>

		{#if !interns}
			<Skeleton class="h-28 w-full rounded-xl" />
			<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
				{#each [0, 1, 2] as k (k)}<Skeleton class="h-48 rounded-xl" />{/each}
			</div>
		{:else}
			<Card.Root class="py-0">
				<dl class="grid grid-cols-2 gap-x-6 gap-y-5 px-5 py-5 sm:px-6 lg:grid-cols-4">
					{@render stat("Total hired", n(s.hired), working.length ? `${working.length} on the clock now` : "")}
					{@render stat("Average tenure", s.averageMs === null ? "—" : dur(s.averageMs))}
					{@render stat(
						"Fastest firing",
						s.fastest ? dur(s.fastest.tenureMs) : "—",
						s.fastest ? `${s.fastest.name}, #${n(s.fastest.number)}` : "",
					)}
					{@render stat(
						"Employee of the Month",
						s.employeeOfTheMonth ? s.employeeOfTheMonth.name : "—",
						s.employeeOfTheMonth
							? `rehired ${s.employeeOfTheMonth.rehires} time${s.employeeOfTheMonth.rehires === 1 ? "" : "s"}`
							: "nobody's been asked back yet",
						!s.employeeOfTheMonth,
					)}
				</dl>
			</Card.Root>

			{#if working.length}
				<section class="flex flex-col gap-3">
					<h2 class="text-sm font-medium">
						On the clock <span class="text-muted-foreground">· {n(working.length)}</span>
					</h2>
					<ul class="divide-y rounded-xl border">
						{#each working as i (i.number)}
							<li class="flex items-center gap-3 px-4 py-3">
								<img src={i.portrait} alt="" class="size-9 shrink-0 rounded-lg bg-muted" />
								<div class="min-w-0 flex-1">
									<div class="truncate text-sm font-medium">{i.name}</div>
									<div class="truncate text-xs text-muted-foreground">
										<span class="font-mono">#{n(i.number)}</span> · {teams.get(i.number) ?? i.school}
									</div>
								</div>
								<span class="flex items-center gap-2 font-mono text-xs tabular-nums text-muted-foreground" title="Time on this shift">
									<span class="size-1.5 rounded-full bg-emerald-400"></span>{clock(now - (i.clockedInAt ?? now))}
								</span>
								{#if i.slack}
									<a
										href={i.slack}
										target="_blank"
										rel="noreferrer"
										class="text-xs text-muted-foreground hover:text-foreground"
										aria-label={`${i.name}'s Slack thread`}
									>
										<ExternalLinkIcon class="size-3.5" />
									</a>
								{/if}
							</li>
						{/each}
					</ul>
				</section>
			{/if}

			<section class="flex flex-col gap-4">
				<h2 class="text-sm font-medium">Former interns <span class="text-muted-foreground">· {n(former.length)}</span></h2>
				{#if !former.length}
					<Empty.Root class="rounded-xl border border-dashed py-16">
						<Empty.Header>
							<Empty.Media variant="icon"><IdCardIcon /></Empty.Media>
							<Empty.Title>The wall is empty</Empty.Title>
							<Empty.Description>Nobody has been fired yet. Give it a minute.</Empty.Description>
						</Empty.Header>
					</Empty.Root>
				{:else}
					<div class="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
						{#each former as i (i.number)}
							{@const mood = i.mood ? MOODS[i.mood] : null}
							<Card.Root class="gap-0 py-0">
								<div class="flex flex-1 flex-col gap-4 p-5">
									<div class="flex items-start gap-3">
										{@render avatar(i)}
										<div class="min-w-0 flex-1">
											<div class="flex items-center gap-1.5">
												<span class="truncate font-medium">{i.name}</span>
												{#if s.employeeOfTheMonth?.number === i.number}
													<TrophyIcon class="size-3.5 shrink-0 text-amber-400" aria-label="Employee of the Month" />
												{/if}
											</div>
											<div class="truncate font-mono text-xs text-muted-foreground">Intern #{n(i.number)}</div>
										</div>
										{#if mood}<Badge variant="outline" class={mood.tone}>{mood.label}</Badge>{/if}
									</div>
									<p class="text-[15px] leading-snug font-medium text-pretty">{i.jobTitle ?? "Did something, probably"}</p>
									{#if teams.get(i.number)}
										<p class="-mt-2 flex items-center gap-1.5 text-xs text-muted-foreground">
											<UsersIcon class="size-3 shrink-0" />{teams.get(i.number)}
										</p>
									{/if}
									{#if i.lastWords}
										<blockquote class="border-l-2 pl-3 text-sm text-muted-foreground italic text-pretty">
											“{i.lastWords}”
										</blockquote>
									{/if}
								</div>
								<div class="flex items-center gap-3 border-t bg-muted/20 px-5 py-3 text-xs text-muted-foreground">
									<span class="font-mono tabular-nums text-foreground/80" title="Time on the clock">{dur(i.tenureMs)}</span>
									<span title={i.firedAt ? day(i.firedAt) : ""}>
										{i.status === "retired" ? "Retired" : "Fired"}{i.firedAt ? ` ${day(i.firedAt)}` : ""}
									</span>
									{#if i.rehires}
										<span class="flex items-center gap-1" title="Times rehired"><RepeatIcon class="size-3" />{i.rehires}</span>
									{/if}
									{#if i.slack}
										<a
											href={i.slack}
											target="_blank"
											rel="noreferrer"
											class="ml-auto flex items-center gap-1 hover:text-foreground"
											aria-label={`${i.name}'s Slack thread`}
										>
											Slack <ExternalLinkIcon class="size-3" />
										</a>
									{/if}
								</div>
							</Card.Root>
						{/each}
					</div>
				{/if}
			</section>
		{/if}
	</main>
</div>
