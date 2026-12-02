<script lang="ts">
import { Button } from "@ui-sdk/svelte/button";
import { Textarea } from "@ui-sdk/svelte/textarea";
import Panel from "../lib/Panel.svelte";
import { api, view, when } from "../lib/state.svelte.ts";

type Result = { columns: string[]; rows: Record<string, unknown>[]; truncated: boolean };

const examples = [
	"SELECT name, count(*) AS calls, round(avg(duration), 1) AS avg_ms, round(max(duration), 1) AS max_ms\nFROM spans WHERE start > :since\nGROUP BY name ORDER BY calls DESC LIMIT 20",
	"SELECT time, severity, body, trace_id FROM logs\nWHERE severity_number >= 13 AND time > :since\nORDER BY time DESC LIMIT 50",
	"SELECT attributes->>'$.\"tool.name\"' AS tool, count(*) AS calls, round(avg(duration)) AS avg_ms\nFROM spans WHERE name LIKE 'tool.%' AND start > :since\nGROUP BY tool ORDER BY calls DESC",
	"SELECT time, sum(value) / 1e6 AS rss_mb FROM metrics\nWHERE name = 'process.memory.usage' AND time > :since\nGROUP BY time ORDER BY time DESC LIMIT 60",
];

let query = $state(localStorage.getItem("observe.query") ?? examples[0]);
let result: Result | undefined = $state();
let error = $state("");
let running = $state(false);
let took = $state(0);

const run = async () => {
	running = true;
	error = "";
	localStorage.setItem("observe.query", query);
	const started = performance.now();
	try {
		result = await api<Result>(`/api/sql?since=${view.since}`, { method: "POST", body: JSON.stringify({ query }) });
	} catch (e) {
		error = e instanceof Error ? e.message : String(e);
	} finally {
		took = performance.now() - started;
		running = false;
	}
};

const timeColumns = new Set(["start", "time", "at", "first_seen", "last_seen", "changed_at"]);
const cell = (column: string, v: unknown) =>
	timeColumns.has(column) && typeof v === "number" && v > 1e12
		? when(v)
		: v === null
			? "null"
			: typeof v === "number"
				? Number.isInteger(v)
					? String(v)
					: v.toFixed(2)
				: String(v);
</script>

<div class="grid gap-4">
	<Panel title="SQL">
		{#snippet aside()}
			<span>Read-only SQLite. <span class="num">:since</span> is the start of the range, <span class="num">:now</span> is now, in ms.</span>
		{/snippet}
		<Textarea
			aria-label="SQL query"
			class="num min-h-32 w-full text-[12px]"
			spellcheck="false"
			bind:value={query}
			onkeydown={(e: KeyboardEvent) => {
				if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
					e.preventDefault();
					run();
				}
			}}
		/>
		<div class="mt-2.5 flex flex-wrap items-center gap-2">
			<Button onclick={run} disabled={running}>Run <span class="text-muted-foreground">⌘↵</span></Button>
			<span class="ms-2 text-muted-foreground">Examples:</span>
			{#each ["Slowest operations", "Warnings", "Tool calls", "Memory"] as label, i (label)}
				<Button onclick={() => (query = examples[i])}>{label}</Button>
			{/each}
		</div>
		<details class="mt-3 text-muted-foreground">
			<summary class="cursor-pointer">Tables</summary>
			<pre class="num mt-2 text-[11px] whitespace-pre-wrap">spans(trace_id, span_id, parent_id, name, service, kind, start, duration, status 'ok'|'error'|'unset', status_message, attributes JSON, events JSON, scope, version)
logs(id, time, severity_number, severity, body, trace_id, span_id, service, scope, attributes JSON)
metrics(time, name, unit, kind, service, attributes JSON, value, count, min, max, series_id)   -- a view over series and points
errors(fingerprint, service, kind, name, type, message, first_seen, last_seen, count, status, note, ...)
occurrences(id, fingerprint, at, trace_id, span_id, detail JSON)
Attributes: attributes->>'$."tool.name"'. Times are ms since the epoch; durations are ms.</pre>
		</details>
	</Panel>
	{#if error}<p class="num text-bad">{error}</p>{/if}
	{#if result}
		<Panel title="{result.rows.length}{result.truncated ? '+' : ''} rows" flush>
			{#snippet aside()}<span class="num">{Math.round(took)} ms</span>{/snippet}
			<div class="max-h-[60vh] overflow-auto">
				<table class="w-full">
					<thead class="sticky top-0 bg-panel text-left text-muted-foreground">
						<tr class="border-b border-border">
							{#each result.columns as c (c)}<th class="px-3 py-2 font-normal whitespace-nowrap">{c}</th>{/each}
						</tr>
					</thead>
					<tbody>
						{#each result.rows as row, i (i)}
							<tr class="border-b border-border/50 align-top hover:bg-muted/40">
								{#each result.columns as c (c)}
									<td class="num max-w-[40rem] px-3 py-1 break-words">
										{#if c === "trace_id" && typeof row[c] === "string"}
											<a class="text-brand hover:underline" href="/traces/{row[c]}">{row[c]}</a>
										{:else}
											{cell(c, row[c])}
										{/if}
									</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		</Panel>
	{/if}
</div>
