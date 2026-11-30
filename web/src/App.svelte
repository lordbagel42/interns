<script lang="ts">
import DoorOpenIcon from "@lucide/svelte/icons/door-open";
import IdCardIcon from "@lucide/svelte/icons/id-card";
import { onMount, tick } from "svelte";
import Assignment from "$lib/components/transcript/assignment.svelte";
import ChatMessage from "$lib/components/transcript/chat-message.svelte";
import HandIn from "$lib/components/transcript/hand-in.svelte";
import InternCard from "$lib/components/transcript/intern-card.svelte";
import Minimap from "$lib/components/transcript/minimap.svelte";
import Run from "$lib/components/transcript/run.svelte";
import TeamPanel from "$lib/components/transcript/team-panel.svelte";
import * as Empty from "$lib/components/ui/empty/index.js";
import * as Marker from "$lib/components/ui/marker/index.js";
import { Skeleton } from "$lib/components/ui/skeleton/index.js";
import { clock, parseAssignment, type Transcript, tod, toRows, totals } from "$lib/transcript.js";
import { view } from "$lib/view.svelte.js";

const key = location.pathname.split("/").filter(Boolean).pop() ?? "";
/** The system prompt and the context HR handed over show only when the URL ends with ?debug. */
const debug = new URLSearchParams(location.search).has("debug");
let data = $state<Transcript | null>(null);
let missing = $state(false);
let offline = $state(false);

const working = $derived(data?.intern.status === "working");
const steps = $derived(data?.steps ?? []);
const first = $derived(steps[0]?.kind === "input" ? steps[0] : null);
const start = $derived(steps[0]?.at ?? 0);
const shaped = $derived(toRows(steps, view.now));
const end = $derived(
	working
		? view.now
		: (shaped.handIn?.at ?? Math.max(0, ...steps.map((s) => s.at + (s.kind === "tool" ? (s.durationMs ?? 0) : 0)))),
);
const assignment = $derived(first ? parseAssignment(first.text) : null);
const cost = $derived(totals(steps));
const lastRun = $derived(shaped.rows.findLast((r) => r.type === "run")?.id);

const nearBottom = () => innerHeight + scrollY >= document.documentElement.scrollHeight - 160;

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
		const follow = data !== null && nearBottom() && scrollY > 0;
		const grew = next.steps.length !== data?.steps.length;
		data = next;
		view.now = Date.now();
		document.title = `${next.intern.name} · Intern #${next.intern.number.toLocaleString("en-US")}`;
		if (follow && grew) {
			await tick();
			scrollTo({ top: document.documentElement.scrollHeight, behavior: "smooth" });
		}
	}
	if (!data || data.intern.status === "working") setTimeout(poll, 2000);
}

onMount(() => {
	poll();
	const t = setInterval(() => {
		if (working) view.now = Date.now();
	}, 1000);
	return () => clearInterval(t);
});
</script>

<div class="min-h-dvh">
	<header class="sticky top-0 z-20 border-b bg-background/80 backdrop-blur-md">
		<div class="mx-auto flex h-14 max-w-6xl items-center gap-3 px-4 sm:px-6">
			<a href="/" class="flex items-center gap-2 text-sm font-medium">
				<span class="grid size-6 place-items-center rounded-md bg-foreground text-background"><IdCardIcon class="size-3.5" /></span>
				Disposable Interns
			</a>
			<span class="text-muted-foreground/40">/</span>
			<span class="truncate text-sm text-muted-foreground">
				{#if data}{data.intern.name} <span class="hidden sm:inline">· Intern #{data.intern.number.toLocaleString("en-US")}</span>{:else}Transcript{/if}
			</span>
			<div class="ml-auto flex items-center gap-3 text-xs">
				{#if offline}<span class="text-amber-400">Reconnecting…</span>{/if}
				{#if data && start}
					<span class="flex items-center gap-2 font-mono text-muted-foreground tabular-nums">
						{#if working}<span class="size-1.5 animate-pulse rounded-full bg-brand"></span>{/if}
						{clock(end - start)}
					</span>
				{/if}
			</div>
		</div>
	</header>

	{#if missing}
		<Empty.Root class="min-h-[70dvh]">
			<Empty.Header>
				<Empty.Media variant="icon"><IdCardIcon /></Empty.Media>
				<Empty.Title>No intern at this desk</Empty.Title>
				<Empty.Description>
					HR has no transcript at this address. The link may be mistyped, or this intern's file was shredded.
				</Empty.Description>
			</Empty.Header>
		</Empty.Root>
	{:else if !data}
		<div class="mx-auto flex max-w-3xl flex-col gap-4 px-4 py-10 sm:px-6">
			<Skeleton class="h-48 w-full rounded-xl" />
			<Skeleton class="ml-auto h-16 w-2/3 rounded-xl" />
			<Skeleton class="h-5 w-1/2" />
			<Skeleton class="h-5 w-2/5" />
		</div>
	{:else}
		<div class="mx-auto grid max-w-6xl gap-10 px-4 py-8 sm:px-6 sm:py-10 xl:grid-cols-[minmax(0,1fr)_280px]">
			<main class="mx-auto flex w-full max-w-3xl min-w-0 flex-col gap-7">
				<InternCard intern={data.intern} {assignment} {start} {end} handIn={shaped.handIn} totals={cost} />

				{#if data.team}
					<TeamPanel team={data.team} current={data.intern.number} viewKey={key} />
				{/if}

				{#if first}
					<Assignment step={first} {assignment} {start} {debug} />
				{/if}

				{#each shaped.rows as row (row.id)}
					{#if row.type === "run"}
						<Run run={row} live={working && row.id === lastRun} />
					{:else if row.type === "said"}
						<ChatMessage
							id={row.id}
							who={data.intern.name}
							text={row.step.text}
							at={row.step.at}
							{start}
							intern
							tag="posted in Slack"
						/>
					{:else if row.type === "post"}
						<ChatMessage id={row.id} who={data.intern.name} text={row.text} at={row.step.at} {start} intern tag={row.tag} />
					{:else if row.reply.team}
						<ChatMessage id={row.id} who={row.reply.who} text={row.reply.text} at={row.step.at} {start} tag="messaged the team" />
					{:else}
						<ChatMessage
							id={row.id}
							who={row.reply.who}
							text={row.reply.text}
							at={row.step.at}
							{start}
							person
							tag={row.reply.hirer ? "hired them · replied" : "replied in Slack"}
						/>
					{/if}
				{/each}

				{#if shaped.handIn}
					<HandIn step={shaped.handIn} intern={data.intern} />
				{/if}

				{#if working}
					<div class="flex items-center gap-2.5 text-sm text-muted-foreground">
						<span class="flex gap-1">
							{#each [0, 150, 300] as delay (delay)}
								<span class="size-1.5 animate-pulse rounded-full bg-brand" style={`animation-delay:${delay}ms`}></span>
							{/each}
						</span>
						<span class="shimmer">{data.intern.name} is working</span>
					</div>
				{:else}
					<Marker.Root variant="separator" class="text-xs">
						{#if !shaped.handIn}<DoorOpenIcon class="size-3.5" />{/if}
						{data.intern.status === "retired" ? "Retired" : "Fired"}{end ? ` at ${tod(end)}` : ""}{shaped.handIn ? "" : " without handing anything in"}
					</Marker.Root>
				{/if}

				<footer class="pt-6 text-xs text-muted-foreground/70">
					Read-only transcript from Intern HR. {working ? "Updates live while they're on the clock." : "The shift is over; this page won't change."}
				</footer>
			</main>

			<aside class="hidden xl:block">
				<div class="sticky top-20 max-h-[calc(100dvh-6rem)] overflow-y-auto pr-1">
					<Minimap rows={shaped.rows} handIn={shaped.handIn} {start} {end} name={data.intern.name} />
				</div>
			</aside>
		</div>
	{/if}
</div>
