<script lang="ts">
import ArrowRightIcon from "@lucide/svelte/icons/arrow-right";
import CheckIcon from "@lucide/svelte/icons/check";
import CopyIcon from "@lucide/svelte/icons/copy";
import IdCardIcon from "@lucide/svelte/icons/id-card";
import PlayIcon from "@lucide/svelte/icons/play";
import { onMount } from "svelte";
import IdBadge from "$lib/components/home/id-badge.svelte";
import { Button } from "$lib/components/ui/button/index.js";
import { dur } from "$lib/transcript.js";
import { type FormerIntern, stats } from "$lib/wall.js";
import poster from "./assets/demo-poster.jpg";
import fireworks from "./assets/fireworks.png";
import sprites from "./assets/sprites.png";

const REPO = "https://github.com/lordbagel42/interns";
const GUIDE = `${REPO}/blob/main/SELFHOST.md`;
/** The demo video. It is too big for this page, so it lives on its own address. */
const DEMO: string = import.meta.env.VITE_DEMO_VIDEO ?? "https://intern-media.raygen.dev/disposable-interns.mp4";
/** The video has no speech. Its only sound is the music, which is what the captions say. */
const CAPTIONS = `data:text/vtt,${encodeURIComponent("WEBVTT\n\n00:00.000 --> 01:45.400\n[Hold music: “Local Forecast – Elevator” by Kevin MacLeod]\n")}`;
/** What a person gives their coding agent to get their own front desk. */
const PROMPT =
	"Read https://raw.githubusercontent.com/lordbagel42/interns/main/SELFHOST.md and set up my own Disposable Interns with me. Follow it step by step, and stop to ask me whenever it says I have to do something.";

/**
 * The shift the video replays (Juniper, Intern #183): the real time since the ask, what happened, and where the video
 * shows it, in seconds.
 */
const SHIFT = [
	{ at: "0:00", what: "raygen asks in Slack: “hey intern can you fix this overlap on my personal site”", see: 9.5 },
	{ at: "0:05", what: "HR hires Juniper and prints a badge", see: 12.8 },
	{ at: "0:19", what: "Juniper says hi and gets to work on a computer of their own", see: 17.2 },
	{ at: "1:44", what: "The fix is written: 7 lines of CSS", see: 21.5 },
	{ at: "3:12", what: "Juniper calls in a senior engineer for a review", see: 37.3 },
	{ at: "3:54", what: "Montgomery, Principal Engineer: “it’s safe, open the PR”", see: 45.2 },
	{ at: "4:42", what: "The pull request is open", see: 55.2 },
	{ at: "4:42", what: "Juniper is fired", see: 72.2, fired: true },
];

const TERMS = [
	{
		term: "A computer of their own",
		detail:
			"Every intern works on a Fly.io Sprite: a sandboxed Linux computer with root, a browser, Postgres and the usual toolchains. Nothing runs on your machine.",
	},
	{
		term: "No keys",
		detail:
			"There are no GitHub or Slack keys on an intern’s computer. GitHub and web search go through Sprites connectors (GitHub and Firecrawl), which add the credentials on Sprites’ side, and Slack goes through HR.",
	},
	{
		term: "Pull requests only",
		detail: "A push lands in a fork the interns share. Every change reaches you as a pull request you can read first.",
	},
	{
		term: "Fast enough to watch",
		detail:
			"Fireworks AI serves the model. In the shift above, 49 model turns took 95 seconds in total, at up to 521 tokens a second.",
	},
	{
		term: "A senior engineer on call",
		detail:
			"An intern who is stuck, or told to get a review, calls in a principal engineer (Claude), who reads the change on the same computer and answers in the thread.",
	},
	{
		term: "Fifteen-minute shifts",
		detail:
			"A shift ends when the job is handed in, or after 15 minutes. HR fires the intern either way. Rehire them in the thread for another shift on the same computer; the Wall counts every shift.",
	},
	{
		term: "Everything on the record",
		detail:
			"Each shift has a live, read-only transcript: every command, every model turn and its speed. The intern’s last words go on the Wall.",
	},
];

let interns = $state<FormerIntern[] | null>(null);
let copied = $state(false);
let video = $state<HTMLVideoElement | null>(null);

const former = $derived(
	(interns ?? []).filter((i) => i.status !== "working").sort((a, b) => (b.firedAt ?? 0) - (a.firedAt ?? 0)),
);
const latest = $derived(former[0] ?? null);
const quoted = $derived(former.filter((i) => i.lastWords).slice(0, 3));
const s = $derived(stats(interns ?? []));

onMount(async () => {
	document.title = "Disposable Interns · hey intern, fix this";
	try {
		const res = await fetch("/api/wall", { cache: "no-store" });
		if (res.ok) interns = (await res.json()) as FormerIntern[];
	} catch {
		// The page reads the same without the Wall: the badge stays the next intern's.
	}
});

let promptText = $state<HTMLElement | null>(null);
const copy = async () => {
	try {
		await navigator.clipboard.writeText(PROMPT);
		copied = true;
		setTimeout(() => {
			copied = false;
		}, 2000);
	} catch {
		// No clipboard here (an old browser, or a page that is not secure): select the text, ready for a manual copy.
		if (promptText) getSelection()?.selectAllChildren(promptText);
	}
};

/** Plays the video from the moment that shows a step of the shift. */
const show = (seconds: number) => {
	if (!video) return;
	video.currentTime = seconds;
	video.play().catch(() => undefined);
	video.scrollIntoView({ behavior: "smooth", block: "nearest" });
};

const n = (x: number) => x.toLocaleString("en-US");
</script>

<div class="min-h-dvh overflow-x-clip">
	<header class="sticky top-0 z-20 border-b bg-background/80 backdrop-blur-md">
		<div class="mx-auto flex h-14 max-w-6xl items-center gap-5 px-4 sm:px-6">
			<a href="/" class="flex items-center gap-2 text-sm font-medium">
				<span class="grid size-6 place-items-center rounded-md bg-foreground text-background"><IdCardIcon class="size-3.5" /></span>
				Disposable Interns
			</a>
			<nav class="ml-auto flex items-center gap-1 text-sm text-muted-foreground sm:gap-4">
				<a href="/wall" class="rounded-md px-2 py-1 hover:text-foreground">The Wall</a>
				<a href={REPO} class="hidden rounded-md px-2 py-1 hover:text-foreground sm:block">GitHub</a>
				<Button href="#run-your-own" size="sm">Run your own</Button>
			</nav>
		</div>
	</header>

	<main>
		<section class="mx-auto grid max-w-6xl items-center gap-x-10 gap-y-16 px-4 pt-16 pb-20 sm:px-6 sm:pt-24 lg:grid-cols-[minmax(0,1fr)_auto] lg:pb-28">
			<div class="flex flex-col items-start">
				<h1 class="text-[clamp(2.75rem,8vw,5.5rem)] leading-[0.95] font-extrabold tracking-[-0.035em] text-balance">
					Hey intern, <span class="text-brand">fix this.</span>
				</h1>
				<p class="mt-7 max-w-[34rem] text-lg leading-relaxed text-muted-foreground sm:text-xl">
					Say it in Slack. A fresh AI intern gets its own Linux computer, does the one job, opens a pull request, and gets
					<span class="font-medium text-destructive">fired</span>.
				</p>
				<div class="mt-9 flex flex-wrap items-center gap-3">
					<Button href="#run-your-own" size="lg" class="h-11 px-5 text-[15px]">Run your own <ArrowRightIcon /></Button>
					<Button href="#demo" variant="outline" size="lg" class="h-11 px-5 text-[15px]"><PlayIcon /> Watch a shift</Button>
				</div>
				<ul class="mt-14 flex flex-wrap gap-x-9 gap-y-4">
					<li class="flex items-center gap-3">
						<img src={fireworks} alt="" class="size-9 rounded-lg" />
						<span class="text-sm leading-tight">
							<a href="https://fireworks.ai" class="font-medium hover:underline">Fireworks AI</a><br />
							<span class="text-muted-foreground">ultrafast inference</span>
						</span>
					</li>
					<li class="flex items-center gap-3">
						<span class="grid size-9 place-items-center rounded-lg bg-[#1c1330]"><img src={sprites} alt="" class="w-6" /></span>
						<span class="text-sm leading-tight">
							<a href="https://sprites.dev" class="font-medium hover:underline">Fly.io Sprites</a><br />
							<span class="text-muted-foreground">sandboxed Linux computers</span>
						</span>
					</li>
				</ul>
			</div>

			<div class="flex flex-col items-center gap-8 justify-self-center pt-16 lg:pt-0 lg:pr-6">
				<div class="text-[13px] [--strap-fade:5em] [--strap:7em] sm:text-[15px] lg:[--strap-fade:0em] lg:[--strap:120vh]">
					{#key latest?.number}
						<IdBadge intern={latest} />
					{/key}
				</div>
				<p class="max-w-[19rem] text-center text-sm text-muted-foreground">
					{#if latest}
						{latest.name} was the last one out, after {dur(latest.tenureMs)} on the clock.
						<a href="/wall" class="text-foreground underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground">
							Everyone ends up on the Wall.
						</a>
					{:else if interns}
						Nobody is on the Wall yet. The next intern’s badge prints when someone asks.
					{/if}
				</p>
			</div>
		</section>

		<section id="demo" class="scroll-mt-20 border-t">
			<div class="mx-auto grid max-w-6xl gap-x-12 gap-y-10 px-4 py-20 sm:px-6 lg:grid-cols-[minmax(0,1fr)_19rem] lg:py-28">
				<div class="flex flex-col gap-5 lg:col-span-2">
					<h2 class="text-3xl font-semibold tracking-tight sm:text-4xl">One shift, start to fired</h2>
					<p class="max-w-2xl text-[17px] leading-relaxed text-muted-foreground">
						A real thread from the Hack Club Slack, replayed. raygen asked for a fix on their own site. Juniper, Intern #183,
						<a
							href="https://github.com/lordbagel42/personal-site/pull/15"
							class="text-foreground underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground"
							>opened the pull request</a
						> 4 minutes 42 seconds later.
					</p>
				</div>
				<video
					bind:this={video}
					src={DEMO}
					{poster}
					controls
					preload="none"
					playsinline
					class="aspect-video w-full self-start rounded-xl bg-card ring-1 ring-foreground/10"
				>
					<track kind="captions" src={CAPTIONS} srclang="en" label="English" />
				</video>
				<ol class="flex flex-col self-start border-l">
					{#each SHIFT as step (step.what)}
						<li>
							<button
								type="button"
								onclick={() => show(step.see)}
								class="group -ml-px flex w-full items-baseline gap-4 border-l border-transparent py-2.5 pl-4 text-left outline-none hover:border-foreground/50 focus-visible:border-brand"
							>
								<span class={["w-9 shrink-0 font-mono text-[13px] tabular-nums", step.fired ? "text-destructive" : "text-muted-foreground"]}>
									{step.at}
								</span>
								<span class={["text-sm leading-snug text-pretty", step.fired ? "font-medium text-destructive" : "text-foreground/85 group-hover:text-foreground"]}>
									{step.what}
								</span>
							</button>
						</li>
					{/each}
				</ol>
			</div>
		</section>

		<section class="border-t">
			<div class="mx-auto grid max-w-6xl gap-x-12 gap-y-10 px-4 py-20 sm:px-6 lg:grid-cols-[19rem_minmax(0,1fr)] lg:py-28">
				<div class="flex flex-col gap-4 self-start lg:sticky lg:top-24">
					<h2 class="text-3xl font-semibold tracking-tight sm:text-4xl">Terms of employment</h2>
					<p class="text-[17px] leading-relaxed text-muted-foreground">What every intern gets, and what none of them can touch.</p>
				</div>
				<dl class="divide-y border-y">
					{#each TERMS as { term, detail } (term)}
						<div class="grid gap-x-8 gap-y-1.5 py-5 sm:grid-cols-[13rem_minmax(0,1fr)]">
							<dt class="font-medium">{term}</dt>
							<dd class="max-w-[62ch] leading-relaxed text-muted-foreground text-pretty">{detail}</dd>
						</div>
					{/each}
				</dl>
			</div>
		</section>

		{#if quoted.length}
			<section class="border-t">
				<div class="mx-auto flex max-w-6xl flex-col gap-12 px-4 py-20 sm:px-6 lg:py-28">
					<div class="flex flex-wrap items-end justify-between gap-x-10 gap-y-5">
						<div class="flex flex-col gap-4">
							<h2 class="text-3xl font-semibold tracking-tight sm:text-4xl">Last words</h2>
							<p class="max-w-xl text-[17px] leading-relaxed text-muted-foreground">
								{n(s.hired)} hired here so far{s.averageMs === null ? "" : `, on the clock for ${dur(s.averageMs)} on average`}. Each one
								gets a line on the way out.
							</p>
						</div>
						<Button href="/wall" variant="outline" size="lg" class="h-10 px-4">The Wall of Former Interns <ArrowRightIcon /></Button>
					</div>
					<ul class="grid grid-cols-[minmax(0,1fr)] gap-x-12 gap-y-10 lg:grid-cols-3">
						{#each quoted as i (i.number)}
							<li class="flex min-w-0 flex-col gap-5">
								<blockquote class="text-xl leading-snug font-medium text-pretty sm:text-[1.4rem]">“{i.lastWords}”</blockquote>
								<div class="mt-auto flex items-center gap-3">
									<img src={i.portrait} alt="" class="size-10 shrink-0 rounded-lg bg-muted" />
									<div class="min-w-0 text-sm leading-tight">
										<div class="truncate font-medium">{i.name}, Intern #{n(i.number)}</div>
										<div class="truncate text-muted-foreground">{i.jobTitle ?? "Did something, probably"} · {dur(i.tenureMs)}</div>
									</div>
								</div>
							</li>
						{/each}
					</ul>
				</div>
			</section>
		{/if}

		<section id="run-your-own" class="scroll-mt-14 border-t bg-card/40">
			<div class="mx-auto grid max-w-6xl gap-x-16 gap-y-12 px-4 py-20 sm:px-6 lg:grid-cols-2 lg:py-28">
				<div class="flex min-w-0 flex-col gap-5">
					<h2 class="text-3xl font-semibold tracking-tight sm:text-4xl">Run your own</h2>
					<p class="max-w-[58ch] text-[17px] leading-relaxed text-muted-foreground">
						Disposable Interns is open source, and you host it yourself, on your own Slack and your own accounts. Fork it, then give
						your coding agent the prompt. It sets everything up with you and tells you when a step needs your hands.
					</p>
					<div class="mt-2 overflow-hidden rounded-xl bg-background ring-1 ring-foreground/10">
						<p bind:this={promptText} class="px-5 pt-5 pb-4 font-mono text-[13px] leading-relaxed [overflow-wrap:anywhere] text-foreground/90 select-all">{PROMPT}</p>
						<div class="flex items-center justify-between gap-3 border-t px-5 py-3">
							<span class="text-xs text-muted-foreground">For Amp, Claude Code, Codex and the like</span>
							<Button onclick={copy} size="sm" variant={copied ? "secondary" : "default"} aria-live="polite">
								{#if copied}<CheckIcon /> Copied{:else}<CopyIcon /> Copy prompt{/if}
							</Button>
						</div>
					</div>
					<div class="mt-2 flex flex-wrap gap-x-6 gap-y-2 text-sm">
						<a href={GUIDE} class="underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground">Read the guide yourself</a>
						<a href={REPO} class="underline decoration-foreground/30 underline-offset-4 hover:decoration-foreground">Source on GitHub</a>
					</div>
				</div>
				<div class="flex min-w-0 flex-col gap-10">
					<div class="flex flex-col gap-4">
						<h3 class="text-lg font-medium">What you need</h3>
						<ul class="divide-y border-y text-[15px]">
							<li class="flex gap-4 py-3"><span class="w-28 shrink-0 font-medium">Slack</span><span class="text-muted-foreground">A workspace where you may install an app.</span></li>
							<li class="flex gap-4 py-3"><span class="w-28 shrink-0 font-medium">Fly.io</span><span class="text-muted-foreground">One small machine for HR’s front desk, and a Sprite for each desk.</span></li>
							<li class="flex gap-4 py-3"><span class="w-28 shrink-0 font-medium">Fireworks AI</span><span class="text-muted-foreground">An API key for the model.</span></li>
							<li class="flex gap-4 py-3"><span class="w-28 shrink-0 font-medium">GitHub</span><span class="text-muted-foreground">A spare account for the interns, so they open pull requests and own nothing.</span></li>
						</ul>
					</div>
					<div class="flex flex-col gap-3">
						<h3 class="text-lg font-medium">It keeps itself current</h3>
						<p class="max-w-[58ch] leading-relaxed text-muted-foreground">
							Every setting is an environment variable, so your fork never differs from the original. A workflow in it pulls in each
							improvement and deploys it, once a day, with nothing to merge by hand.
						</p>
					</div>
				</div>
			</div>
		</section>
	</main>

	<footer class="border-t">
		<div class="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-8 text-sm text-muted-foreground sm:px-6">
			<span>The Slack bot is called Intern HR. It is a department, not a person.</span>
			<span class="ml-auto flex gap-5">
				<a href="/wall" class="hover:text-foreground">The Wall</a>
				<a href={GUIDE} class="hover:text-foreground">Self-host guide</a>
				<a href={REPO} class="hover:text-foreground">GitHub</a>
			</span>
		</div>
	</footer>
</div>
