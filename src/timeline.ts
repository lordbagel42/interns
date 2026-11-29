import type { EntryRecord } from "@earendil-works/pi-durable";
import type { HandIn } from "./office.ts";
import type { Mood } from "./persona.ts";

/** What one model turn cost. It rides on the first step that turn produced. */
export type Turn = {
	readonly model: string;
	readonly tokens: number;
	readonly cost: number;
	readonly input?: number;
	readonly output?: number;
	readonly cacheRead?: number;
	/** From the request starting to the response ending. */
	readonly durationMs?: number;
};

/** One thing an intern did, in the order it happened: what it was told, thought, said, and ran. */
export type Step =
	| {
			readonly kind: "input" | "thinking" | "text";
			readonly id: string;
			readonly at: number;
			readonly text: string;
			readonly turn?: Turn;
			/** Text written in the same turn as a tool call: the model narrating its next step, not talking to the thread. */
			readonly aside?: boolean;
	  }
	| {
			readonly kind: "tool";
			readonly id: string;
			readonly at: number;
			readonly name: string;
			readonly args: unknown;
			readonly status: "running" | "done" | "error";
			readonly output: string | undefined;
			readonly durationMs: number | undefined;
			readonly turn?: Turn;
	  };

type Part =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; arguments: unknown }
	| { type: string };
type Message = {
	role?: string;
	content?: string | ReadonlyArray<Part>;
	toolCallId?: string;
	isError?: boolean;
	durationMs?: number;
	timestamp?: number;
	model?: string;
	responseModel?: string;
	usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cost?: { total?: number } };
};

const textOf = (content: Message["content"]) =>
	typeof content === "string"
		? content
		: (content ?? [])
				.map((p) => (p.type === "text" ? (p as { text: string }).text : ""))
				.join("")
				.trim();

/** Turns a conversation's entries, oldest first, into steps. Tool results are folded into the call they answer. */
export const toSteps = (entries: ReadonlyArray<EntryRecord>): ReadonlyArray<Step> => {
	const steps: Step[] = [];
	const calls = new Map<string, number>();
	for (const entry of entries) {
		const message = (entry.model as ReadonlyArray<Message> | undefined)?.[0];
		if (!message) continue;
		const at = message.timestamp ?? 0;
		const id = String(entry.id);
		if (message.role === "user") steps.push({ kind: "input", id, at, text: textOf(message.content) });
		else if (message.role === "assistant" && Array.isArray(message.content)) {
			const first = steps.length;
			const aside = message.content.some((part) => part.type === "toolCall");
			message.content.forEach((part, i) => {
				if (part.type === "thinking" && "thinking" in part && part.thinking.trim())
					steps.push({ kind: "thinking", id: `${id}.${i}`, at, text: part.thinking.trim() });
				else if (part.type === "text" && "text" in part && part.text.trim())
					steps.push({ kind: "text", id: `${id}.${i}`, at, text: part.text.trim(), ...(aside ? { aside } : {}) });
				else if (part.type === "toolCall" && "name" in part) {
					calls.set(part.id, steps.length);
					steps.push({
						kind: "tool",
						id: part.id,
						at,
						name: part.name,
						args: part.arguments,
						status: "running",
						output: undefined,
						durationMs: undefined,
					});
				}
			});
			const step = steps[first];
			if (step && message.usage)
				steps[first] = {
					...step,
					turn: {
						model: message.responseModel ?? message.model ?? "",
						tokens: message.usage.totalTokens ?? 0,
						cost: message.usage.cost?.total ?? 0,
						input: message.usage.input,
						output: message.usage.output,
						cacheRead: message.usage.cacheRead,
						durationMs: message.durationMs,
					},
				};
		} else if (message.role === "toolResult" && message.toolCallId) {
			const index = calls.get(message.toolCallId);
			const call = index === undefined ? undefined : steps[index];
			if (call?.kind === "tool")
				steps[index as number] = {
					...call,
					status: message.isError ? "error" : "done",
					output: textOf(message.content),
					durationMs: message.durationMs,
				};
		}
	}
	return steps;
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A one-line, human title for a tool call, e.g. "$ git clone …" or "Read README.md". */
export const toolTitle = (name: string, args: unknown) => {
	const a = (args ?? {}) as Record<string, unknown>;
	const path = typeof a.path === "string" ? a.path : "";
	switch (name) {
		case "bash":
			return clip(`$ ${String(a.command ?? "").split("\n")[0]}`, 90);
		case "read":
			return clip(`Read ${path}`, 90);
		case "write":
			return clip(`Wrote ${path}`, 90);
		case "edit":
			return clip(`Edited ${path}`, 90);
		case "say":
			return clip(`Said "${String(a.text ?? "")}"`, 90);
		case "hand_in":
			return "Handed in their work";
		default:
			return clip(name.replaceAll("_", " "), 90);
	}
};

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const oneLine = (s: string, n: number) => clip(s.replace(/\s+/g, " ").trim(), n);

/** One step as a line of an intern's own history, for the my_history tool. */
export const describeStep = (s: Step) => {
	const when = new Date(s.at).toISOString().slice(11, 19);
	if (s.kind !== "tool") return `[${when}] ${s.kind}: ${oneLine(s.text, 600)}`;
	const took = s.durationMs === undefined ? "" : ` in ${seconds(s.durationMs)}`;
	// The model turn that wrote this call, with its speed, so per-call speed needs no reconstruction.
	const t = s.turn;
	const speed =
		t?.durationMs && t.output !== undefined
			? ` [turn: ${t.output} tokens out in ${seconds(t.durationMs)}, ${(t.output / (t.durationMs / 1000)).toFixed(1)} tok/s]`
			: "";
	return `[${when}] tool ${s.name} (${s.status}${took})${speed} ${oneLine(JSON.stringify(s.args ?? {}), 300)} → ${oneLine(s.output ?? "", 500)}`;
};

/** What an intern's conversation shows about its model, speed, cost and tool use, for the my_stats tool. */
export const statsOf = (steps: ReadonlyArray<Step>) => {
	const turns = steps.flatMap((s) => (s.turn ? [s.turn] : []));
	const sum = (f: (t: Turn) => number | undefined) => turns.reduce((n, t) => n + (f(t) ?? 0), 0);
	const models = new Map<string, number>();
	for (const t of turns) models.set(t.model || "unknown", (models.get(t.model || "unknown") ?? 0) + 1);
	const timed = turns.filter((t) => t.durationMs && t.output !== undefined) as Array<
		Turn & { durationMs: number; output: number }
	>;
	const rate = (t: { durationMs: number; output: number }) => t.output / (t.durationMs / 1000);
	const rates = timed.map(rate).sort((a, b) => a - b);
	const median = (xs: number[]) => xs[Math.floor(xs.length / 2)] ?? 0;
	const last = timed.at(-1);
	const tools = steps.filter((s) => s.kind === "tool");
	const counts = new Map<string, number>();
	for (const t of tools) counts.set(t.name, (counts.get(t.name) ?? 0) + 1);
	const slowest = tools
		.filter((t) => t.durationMs !== undefined)
		.sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0))
		.slice(0, 3);
	const errors = tools.filter((t) => t.status === "error");
	return [
		`Model turns: ${turns.length}. Served by: ${[...models].map(([m, n]) => `${m} (${n})`).join(", ") || "unknown"}.`,
		`Tokens: ${sum((t) => t.input).toLocaleString("en-US")} in (${sum((t) => t.cacheRead).toLocaleString("en-US")} from cache), ${sum((t) => t.output).toLocaleString("en-US")} out, ${sum((t) => t.tokens).toLocaleString("en-US")} total. Cost: $${sum((t) => t.cost).toFixed(4)}.`,
		timed.length
			? `Speed (output tokens per second of response time, including time to first token): last turn ${rate(last as (typeof timed)[number]).toFixed(1)} tok/s (${last?.output} tokens in ${seconds(last?.durationMs ?? 0)}), median ${median(rates).toFixed(1)}, range ${rates[0]?.toFixed(1)}–${rates.at(-1)?.toFixed(1)} over ${timed.length} turns. Median response time ${seconds(median(timed.map((t) => t.durationMs).sort((a, b) => a - b)))}.`
			: "Speed: no timed turns recorded yet.",
		`Tool calls: ${tools.length} (${[...counts]
			.sort((a, b) => b[1] - a[1])
			.map(([n, c]) => `${n} ×${c}`)
			.join(
				", ",
			)}). Errors: ${errors.length}${errors.length ? ` (latest: ${errors.at(-1)?.kind === "tool" ? errors.at(-1)?.name : ""}: ${oneLine(errors.at(-1)?.output ?? "", 200)})` : ""}.`,
		slowest.length ? `Slowest: ${slowest.map((t) => `${t.name} ${seconds(t.durationMs ?? 0)}`).join(", ")}.` : "",
	]
		.filter(Boolean)
		.join("\n");
};

/** Whether a message reached the intern after their latest hand_in, at or after `since`: a turn nobody waited for. */
export const steeredSince = (since: number) => (steps: ReadonlyArray<Step>) => {
	const last = steps.findLastIndex((s) => s.kind === "tool" && s.name === "hand_in");
	return last >= 0 && steps.slice(last + 1).some((s) => s.kind === "input" && s.at >= since);
};

/** The last hand_in in `steps`, at or after `since` when given. An empty result is still a hand-in: the intern answered in the thread. */
export const handInOf = (steps: ReadonlyArray<Step>, since?: number): HandIn | undefined => {
	const last = steps.findLast(
		(s) => s.kind === "tool" && s.name === "hand_in" && (since === undefined || s.at >= since),
	);
	const args = (last?.kind === "tool" ? last.args : undefined) as Record<string, string> | undefined;
	if (!args || typeof args.result !== "string") return undefined;
	return {
		result: args.result,
		mood: (["smug", "fine", "panicking", "failed"].includes(args.mood ?? "") ? args.mood : "fine") as Mood,
		lastWords: args.last_words ?? "",
		jobTitle: args.job_title ?? "Did something, probably",
	};
};
