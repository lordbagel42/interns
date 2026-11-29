<script lang="ts">
import BoxIcon from "@lucide/svelte/icons/box";
import FilePenIcon from "@lucide/svelte/icons/file-pen";
import FilePlusIcon from "@lucide/svelte/icons/file-plus";
import FileTextIcon from "@lucide/svelte/icons/file-text";
import TerminalIcon from "@lucide/svelte/icons/terminal";
import * as Trace from "$lib/components/ui/trace/index.js";
import { args, dur, splitOutput, type ToolStep, toolName } from "$lib/transcript.js";
import { view } from "$lib/view.svelte.js";
import Code, { type CodeLine } from "./code.svelte";

let { step }: { step: ToolStep } = $props();

const a = $derived(args(step));
const path = $derived(typeof a.path === "string" ? a.path : "");
const command = $derived(typeof a.command === "string" ? a.command : "");
const running = $derived(step.status === "running");
const failed = $derived(step.status === "error");
const Icon = $derived(
	step.name === "bash"
		? TerminalIcon
		: step.name === "read"
			? FileTextIcon
			: step.name === "write"
				? FilePlusIcon
				: step.name === "edit"
					? FilePenIcon
					: BoxIcon,
);

const VERBS: Record<string, [string, string, string]> = {
	bash: ["Running", "Ran", "Failed to run"],
	read: ["Reading", "Read", "Failed to read"],
	write: ["Writing", "Wrote", "Failed to write"],
	edit: ["Editing", "Edited", "Failed to edit"],
};
const verb = $derived.by(() => {
	const v = VERBS[step.name];
	if (!v) return failed ? `${toolName(step.name)} failed` : toolName(step.name);
	return running ? v[0] : failed ? v[2] : v[1];
});
const subject = $derived(
	step.name === "bash"
		? (command.split("\n")[0] ?? "")
		: path || (VERBS[step.name] ? "" : step.title.replace(/^.*?:\s*/, "")),
);
const time = $derived(running ? dur(view.now - step.at) : dur(step.durationMs));

const lines = (text: string, kind?: CodeLine["kind"]): CodeLine[] => text.split("\n").map((t) => ({ text: t, kind }));
const output = $derived(splitOutput(step.output));

const diff = $derived.by(() => {
	const edits = Array.isArray(a.edits) ? (a.edits as Record<string, unknown>[]) : [a];
	return edits.flatMap((e, i) => [
		...(i ? [{ text: "", kind: "dim" as const }] : []),
		...lines(String(e.oldText ?? e.old_string ?? e.oldString ?? ""), "del"),
		...lines(String(e.newText ?? e.new_string ?? e.newString ?? ""), "add"),
	]);
});
const input = $derived.by(() => {
	const { path: _p, ...rest } = a;
	return Object.keys(rest).length ? JSON.stringify(rest, null, 2) : "";
});
</script>

<Trace.Collapsible
	open={view.open[step.id] ?? false}
	onOpenChange={(o) => (view.open[step.id] = o)}
	id={`row-${step.id}`}
	class="scroll-mt-24"
>
	<Trace.CollapsibleTrigger>
		<Trace.Line status={running ? "running" : failed ? "error" : undefined}>
			<Trace.Icon><Icon /></Trace.Icon>
			<Trace.Title>
				{verb}
				{#if subject}<span class="font-mono text-[12.5px] text-foreground/80 in-data-[status=error]:text-destructive">{subject}</span>{/if}
			</Trace.Title>
			{#if time}<Trace.Description class="font-mono text-xs">{time}</Trace.Description>{/if}
		</Trace.Line>
	</Trace.CollapsibleTrigger>
	<Trace.CollapsibleContent class="flex flex-col gap-2 text-foreground">
		{#if step.name === "bash"}
			<Code
				title="Terminal"
				icon={TerminalIcon}
				meta={a.timeout ? `timeout ${a.timeout}s` : undefined}
				lines={[
					...lines(`$ ${command}`, "cmd"),
					...(output.out ? lines(output.out, "dim") : running ? [] : [{ text: "(no output)", kind: "dim" as const }]),
				]}
			/>
		{:else if step.name === "edit"}
			<Code title={path} icon={FilePenIcon} lines={diff} />
		{:else if step.name === "write"}
			<Code title={path} icon={FilePlusIcon} lines={lines(String(a.content ?? ""))} />
		{:else if step.name === "read"}
			<Code title={path} icon={FileTextIcon} lines={lines(output.out || "(empty)", "dim")} />
		{:else}
			{#if input}<Code title="Input" lines={lines(input)} />{/if}
			{#if output.out}<Code title="Output" lines={lines(output.out, "dim")} />{/if}
		{/if}
		{#if output.note}
			<Code variant={failed ? "destructive" : "default"} lines={[{ text: output.note }]} />
		{/if}
		{#if failed && output.out && (step.name === "edit" || step.name === "write")}
			<Code variant="destructive" lines={lines(output.out)} />
		{/if}
	</Trace.CollapsibleContent>
</Trace.Collapsible>
