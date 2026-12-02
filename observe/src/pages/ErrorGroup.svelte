<script lang="ts">
import { Button } from "@ui-sdk/svelte/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "@ui-sdk/svelte/collapsible";
import { Field, FieldLabel } from "@ui-sdk/svelte/field";
import { Input } from "@ui-sdk/svelte/input";
import Panel from "../lib/Panel.svelte";
import Stat from "../lib/Stat.svelte";
import Status from "../lib/Status.svelte";
import { ago, api, count, load, ms, when } from "../lib/state.svelte.ts";
import type { Group } from "./Errors.svelte";

interface Props {
	fingerprint: string;
}

type Occurrence = {
	at: string;
	traceId: string | null;
	spanId: string | null;
	span?: string;
	body?: string;
	status?: string;
	durationMs?: number;
	stacktrace?: string;
	attributes?: Record<string, unknown>;
};

let { fingerprint }: Props = $props();
let version = $state(0);
const data = load<(Group & { occurrences: Occurrence[] }) | null>(() => `/api/errors/${fingerprint}?v=${version}`);
const g = $derived(data.data);
let note = $state("");
let saving = $state(false);

const act = async (action: "fixed" | "ignore" | "reopen") => {
	saving = true;
	try {
		await api(`/api/errors/${fingerprint}/${action}`, { method: "POST", body: JSON.stringify({ note }) });
		note = "";
		version++;
	} finally {
		saving = false;
	}
};
</script>

{#if data.error}<p class="text-bad">{data.error}</p>{/if}
{#if g}
	<div class="grid gap-4">
		<div>
			<a href="/errors" class="text-muted-foreground hover:text-foreground">← Errors</a>
			<h1 class="num mt-2 text-lg break-words">{g.type ? `${g.type}: ` : ""}{g.message || g.name}</h1>
			<div class="mt-1 flex flex-wrap items-center gap-2 text-muted-foreground">
				<Status status={g.status} />
				{#if g.regression}<span class="rounded bg-warn/15 px-1.5 text-[11px] text-warn">regression</span>{/if}
				<span class="num">{g.kind === "span" ? g.name : `${g.name} log`}</span>
				<span>·</span>
				<span>{g.service}</span>
				<span>·</span>
				<span class="num">{g.fingerprint}</span>
			</div>
			{#if g.note}<p class="mt-2">Note: {g.note}</p>{/if}
		</div>
		<div class="grid grid-cols-2 gap-3 md:grid-cols-4">
			<Stat label="Occurrences" value={count(g.count)} />
			<Stat label="First seen" value={ago(g.firstSeen)} hint={when(Date.parse(g.firstSeen))} />
			<Stat label="Last seen" value={ago(g.lastSeen)} hint={when(Date.parse(g.lastSeen))} />
			<Stat label="Status" value={g.status} tone={g.status === "open" ? "bad" : "ok"} />
		</div>
		<Panel title="Triage">
			<form
				class="flex flex-wrap items-end gap-3"
				onsubmit={(e) => {
					e.preventDefault();
					act("fixed");
				}}
			>
				<Field class="min-w-80 flex-1">
					<FieldLabel>Note</FieldLabel>
					<Input bind:value={note} placeholder="fixed in abc1234, or why it is expected" />
				</Field>
				{#if g.status !== "fixed"}<Button type="submit" disabled={saving}>Mark fixed</Button>{/if}
				{#if g.status !== "ignored"}<Button disabled={saving} onclick={() => act("ignore")}>Ignore</Button>{/if}
				{#if g.status !== "open"}<Button disabled={saving} onclick={() => act("reopen")}>Reopen</Button>{/if}
			</form>
			<p class="mt-2 text-muted-foreground">
				A fixed group that fails again is reopened and reported as a regression. An ignored one is only counted.
			</p>
		</Panel>
		<Panel title="Latest occurrences" flush>
			<div class="divide-y divide-border/50">
				{#each g.occurrences as o, i (i)}
					<Collapsible class="px-3.5 py-2">
						<div class="flex items-center gap-3">
							<CollapsibleTrigger class="flex min-w-0 flex-1 items-center gap-3 text-left">
								<span class="num w-32 shrink-0 text-muted-foreground">{when(Date.parse(o.at))}</span>
								<span class="num min-w-0 flex-1 truncate">{o.body ?? o.status ?? o.span}</span>
								{#if o.durationMs !== undefined}<span class="num text-muted-foreground">{ms(o.durationMs)}</span>{/if}
							</CollapsibleTrigger>
							{#if o.traceId}<a class="num text-brand hover:underline" href="/traces/{o.traceId}">trace →</a>{/if}
						</div>
						<CollapsiblePanel>
							{#if o.stacktrace}
								<pre class="num mt-2 max-h-80 overflow-auto rounded-md bg-background p-2.5 text-[11px] whitespace-pre-wrap">{o.stacktrace}</pre>
							{/if}
							{#each Object.entries(o.attributes ?? {}) as [k, v] (k)}
								<div class="num mt-1 text-[11px] break-all"><span class="text-muted-foreground">{k}</span> {typeof v === "string" ? v : JSON.stringify(v)}</div>
							{/each}
						</CollapsiblePanel>
					</Collapsible>
				{/each}
			</div>
		</Panel>
	</div>
{:else if data.data === null}
	<p class="text-muted-foreground">No error group {fingerprint}.</p>
{:else}
	<p class="text-muted-foreground">Loading…</p>
{/if}
