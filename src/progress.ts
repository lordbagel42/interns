import type { KnownBlock } from "@slack/web-api";
import { type Step, toolTitle } from "./timeline.ts";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const rich = (text: string) => ({
	type: "rich_text",
	elements: [{ type: "rich_text_section", elements: [{ type: "text", text: clip(text, 280) }] }],
});

/** A context line linking to an intern's read-only transcript. */
export const watchLink = (url: string, name: string): KnownBlock => ({
	type: "context",
	elements: [{ type: "mrkdwn", text: `:eyes: <${url}|Watch ${name} work> · read-only transcript` }],
});

/**
 * A stint's steps as Slack thinking steps: one plan block whose tasks are the intern's tool calls, each with the thought
 * that led to it and what it returned. Status lines from `say` and text the intern writes outside its tools are posted in the thread on their own, so they are left out.
 */
export const planBlocks = (
	title: string,
	steps: ReadonlyArray<Step>,
	done: boolean,
	watch: KnownBlock,
): ReadonlyArray<KnownBlock> => {
	const tasks: Array<Record<string, unknown>> = [];
	let thought: string | undefined;
	for (const s of steps) {
		if (s.kind === "thinking") thought = s.text;
		if (s.kind !== "tool" || s.name === "say") continue;
		tasks.push({
			task_id: `t${tasks.length}`,
			title: toolTitle(s.name, s.args),
			status: s.status === "done" ? "complete" : s.status === "error" || done ? "error" : "in_progress",
			...(thought ? { details: rich(thought) } : {}),
			...(s.output ? { output: rich(s.output) } : {}),
		});
		thought = undefined;
	}
	if (!done && !tasks.some((t) => t.status === "in_progress"))
		tasks.push({
			task_id: `t${tasks.length}`,
			title: "Thinking…",
			status: "in_progress",
			...(thought ? { details: rich(thought) } : {}),
		});
	if (tasks.length === 0) tasks.push({ task_id: "t0", title: "Answered without running anything", status: "complete" });
	return [{ type: "plan", title, tasks: tasks.slice(-50) }, watch] as unknown as ReadonlyArray<KnownBlock>;
};

/** The "sticking around" note, as small grey print rather than a full message: text and blocks for postBlocks. */
export const lingerNotice = (name: string, linger: string) => {
	const text = `:hourglass_flowing_sand: ${name} is around for ${linger} more. Reply here to keep going.`;
	const blocks: KnownBlock[] = [{ type: "context", elements: [{ type: "mrkdwn", text }] }];
	return [text, blocks] as const;
};
