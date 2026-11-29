import type { EntryRecord } from "@earendil-works/pi-durable";

/** What one model turn cost. It rides on the first step that turn produced. */
export type Turn = { readonly model: string; readonly tokens: number; readonly cost: number };

/** One thing an intern did, in the order it happened: what it was told, thought, said, and ran. */
export type Step =
	| {
			readonly kind: "input" | "thinking" | "text";
			readonly id: string;
			readonly at: number;
			readonly text: string;
			readonly turn?: Turn;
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
	usage?: { totalTokens?: number; cost?: { total?: number } };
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
			message.content.forEach((part, i) => {
				if (part.type === "thinking" && "thinking" in part && part.thinking.trim())
					steps.push({ kind: "thinking", id: `${id}.${i}`, at, text: part.thinking.trim() });
				else if (part.type === "text" && "text" in part && part.text.trim())
					steps.push({ kind: "text", id: `${id}.${i}`, at, text: part.text.trim() });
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
