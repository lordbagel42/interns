/** The transcript as GET /api/interns/:key returns it. Mirrors src/timeline.ts on the front desk. */
/** `output` tokens took `durationMs` from the request starting to the response ending. */
export type Turn = { model: string; tokens: number; cost: number; output?: number; durationMs?: number };
export type TextStep = { kind: "input" | "thinking" | "text"; id: string; at: number; text: string; turn?: Turn };
export type ToolStep = {
	kind: "tool";
	id: string;
	at: number;
	name: string;
	args: unknown;
	status: "running" | "done" | "error";
	output?: string;
	durationMs?: number;
	title: string;
	turn?: Turn;
};
export type Step = TextStep | ToolStep;
export type Intern = {
	number: number;
	name: string;
	school: string;
	status: "working" | "fired" | "retired" | "on_leave";
	jobTitle: string | null;
};
export type Transcript = { intern: Intern; steps: Step[]; team: Team | null };

/** A teammate as GET /api/interns/:key lists them, coordinator first. `key` opens their transcript. */
export type Member = {
	number: number;
	name: string;
	portrait: string;
	status: Intern["status"];
	jobTitle: string | null;
	coordinator: boolean;
	key: string;
	clockedInAt: number | null;
	tenureMs: number;
};
export type TaskState = "ready" | "waiting" | "blocked" | "claimed" | "completed" | "failed" | "canceled";
export type BoardTask = {
	id: string;
	text: string;
	state: TaskState;
	holder: number | null;
	result: string | null;
	reason: string | null;
	at: number;
};
export type BoardMessage = { id: string; from: number | null; text: string; at: number };
/** Everyone on the intern's team and their shared board, oldest first. */
export type Team = { members: Member[]; tasks: BoardTask[]; messages: BoardMessage[] };

export type Assignment = {
	preamble: string;
	requester: string;
	request: string;
	task: string;
	context: { who: string; text: string }[];
};

/** HR's first message: who asked, what HR understood, and the Slack thread around it. */
export const parseAssignment = (text: string): Assignment | null => {
	const m =
		/^([\s\S]*?)(?:^|\n)([^\n]+?) wrote: "([\s\S]*?)"\n\nWhat HR understood the task to be: ([\s\S]*?)\n\nThe Slack conversation around it, oldest first:\n([\s\S]*)$/.exec(
			text,
		);
	if (!m) return null;
	const context: Assignment["context"] = [];
	for (const line of (m[5] ?? "").split("\n")) {
		const l = /^\[([^\]]+)\] ?([\s\S]*)$/.exec(line);
		if (l) context.push({ who: l[1] ?? "", text: l[2] ?? "" });
		else if (context.length) (context.at(-1) as { text: string }).text += `\n${line}`;
	}
	return {
		preamble: (m[1] ?? "").trim(),
		requester: m[2] ?? "",
		request: m[3] ?? "",
		task: (m[4] ?? "").trim(),
		context,
	};
};

export type Reply = { who: string; hirer: boolean; text: string; team?: boolean };

/** Later inputs are people replying in the Slack thread while the intern works. */
export const parseReply = (text: string): Reply => {
	const team = /^\[Team\]\s+([^:\n]+):\s*([\s\S]*)$/.exec(text);
	if (team) return { who: team[1] ?? "", hirer: false, text: (team[2] ?? "").trim(), team: true };
	let m = /^\[Slack\]\s+(.+?)(?:\s+\(([^)]*)\))?\s+replied[^\n]*?:?\s*\n([\s\S]*)$/.exec(text);
	if (m) return { who: m[1] ?? "", hirer: /hired/.test(m[2] ?? ""), text: (m[3] ?? "").trim() };
	m = /^([^\n:]{1,60}?) says: ([\s\S]*)$/.exec(text);
	if (m) return { who: m[1] ?? "", hirer: false, text: (m[2] ?? "").trim() };
	return { who: "Someone in Slack", hirer: false, text: text.replace(/^\[Slack\]\s*/, "").trim() };
};

/** What the page shows, top to bottom. Steps between two messages collapse into one run of work. */
export type Row =
	| { type: "run"; id: string; steps: Step[]; start: number; end: number }
	| { type: "said"; id: string; step: TextStep }
	| { type: "post"; id: string; step: ToolStep; text: string; tag: string }
	| { type: "reply"; id: string; step: TextStep; reply: Reply };

const argsOf = (s: ToolStep) => (s.args && typeof s.args === "object" ? (s.args as Record<string, unknown>) : {});
export const args = argsOf;

/** Tools whose text the page shows as a message, with what the intern did with it. */
const POSTS: Record<string, { field: string; tag: string }> = {
	say: { field: "text", tag: "posted in Slack" },
	team_message: { field: "text", tag: "messaged the team" },
	hire_teammate: { field: "job", tag: "hired a teammate for" },
};

/** When a step stopped: a tool's end, or the start of whatever came next. */
const endOf = (s: Step, next: Step | undefined, now: number) =>
	s.kind === "tool" ? (s.status === "running" ? now : s.at + (s.durationMs ?? 0)) : Math.max(s.at, next?.at ?? s.at);

export const toRows = (steps: Step[], now: number) => {
	const rows: Row[] = [];
	let run: Extract<Row, { type: "run" }> | null = null;
	let handIn: ToolStep | null = null;
	steps.forEach((s, i) => {
		if (i === 0 && s.kind === "input") return;
		if (s.kind === "tool" && s.name === "hand_in") {
			handIn = s;
			return;
		}
		if (s.kind === "thinking" || (s.kind === "tool" && !POSTS[s.name])) {
			if (!run) {
				run = { type: "run", id: `run-${s.id}`, steps: [], start: s.at, end: s.at };
				rows.push(run);
			}
			run.steps.push(s);
			run.end = Math.max(run.end, endOf(s, steps[i + 1], now));
			return;
		}
		run = null;
		if (s.kind === "tool") {
			const post = POSTS[s.name] ?? { field: "text", tag: "" };
			const text = argsOf(s)[post.field];
			rows.push({ type: "post", id: s.id, step: s, text: typeof text === "string" ? text : s.title, tag: post.tag });
		} else if (s.kind === "text") rows.push({ type: "said", id: s.id, step: s });
		else if (s.kind === "input") rows.push({ type: "reply", id: s.id, step: s, reply: parseReply(s.text) });
	});
	return { rows, handIn: handIn as ToolStep | null };
};

const TOOL_NAMES: Record<string, string> = { bash: "Bash", read: "Read", write: "Write", edit: "Edit" };
export const toolName = (name: string) =>
	TOOL_NAMES[name] ??
	name
		.replace(/^sprite_/, "")
		.replaceAll("_", " ")
		.replace(/^./, (c) => c.toUpperCase());

/** "12 tool actions · Bash×7 · Read×3 · 2 thoughts" */
export const runSummary = (steps: Step[]) => {
	const tools = steps.filter((s): s is ToolStep => s.kind === "tool");
	const thoughts = steps.length - tools.length;
	const counts = new Map<string, number>();
	for (const t of tools) counts.set(toolName(t.name), (counts.get(toolName(t.name)) ?? 0) + 1);
	const parts = [...counts].sort((a, b) => b[1] - a[1]).map(([n, c]) => (c > 1 ? `${n}×${c}` : n));
	const head = tools.length
		? `${tools.length} tool action${tools.length === 1 ? "" : "s"}`
		: `Thought ${thoughts === 1 ? "once" : `${thoughts} times`}`;
	const tail = tools.length && thoughts ? [`${thoughts} thought${thoughts === 1 ? "" : "s"}`] : [];
	return [head, ...parts, ...tail].join(" · ");
};

/** `speed` is output tokens per second of model response time over every timed turn, `last` the newest turn's. */
export type Totals = { tokens: number; cost: number; models: string[]; speed: number | null; last: number | null };
export const totals = (steps: Step[]): Totals => {
	const models = new Set<string>();
	let tokens = 0;
	let cost = 0;
	let output = 0;
	let ms = 0;
	let last: number | null = null;
	for (const s of steps)
		if (s.turn) {
			tokens += s.turn.tokens;
			cost += s.turn.cost;
			if (s.turn.model) models.add(s.turn.model.split("/").pop() ?? s.turn.model);
			if (s.turn.durationMs && s.turn.output !== undefined) {
				output += s.turn.output;
				ms += s.turn.durationMs;
				last = s.turn.output / (s.turn.durationMs / 1000);
			}
		}
	return { tokens, cost, models: [...models], speed: ms ? output / (ms / 1000) : null, last };
};

/** Pulls the harness's trailing note, like "[error] Command exited with code 1", off a tool's output. */
export const splitOutput = (out = "") => {
	const m = /\n?<harness>\s*([\s\S]*?)\s*<\/harness>\s*$/.exec(out);
	if (!m) return { out: out.replace(/\s+$/, ""), note: "" };
	return { out: out.slice(0, m.index).replace(/\s+$/, ""), note: (m[1] ?? "").replace(/^\[error\]\s*/, "") };
};

const two = (n: number) => String(n).padStart(2, "0");
export const clock = (ms: number) => {
	const s = Math.max(0, Math.floor(ms / 1000));
	const h = Math.floor(s / 3600);
	return h ? `${h}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
};
export const dur = (ms: number | undefined) => {
	if (ms == null) return "";
	if (ms < 60_000) return `${Math.max(0.1, ms / 1000).toFixed(1)}s`;
	const m = Math.floor(ms / 60_000);
	return m >= 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${m}m ${two(Math.floor(ms / 1000) % 60)}s`;
};
export const tod = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
export const day = (ms: number) =>
	new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
export const compact = (n: number) => new Intl.NumberFormat("en-US", { notation: "compact" }).format(n);
export const money = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : `$${n.toFixed(2)}`);
export const initials = (name: string) =>
	(name || "?")
		.trim()
		.split(/\s+/)
		.slice(0, 2)
		.map((w) => w[0])
		.join("")
		.toUpperCase();

/** The team board's columns, left to right. Dropped shows only when a task failed or was canceled. */
export const COLUMNS: { label: string; states: TaskState[] }[] = [
	{ label: "To do", states: ["ready", "waiting", "blocked"] },
	{ label: "In progress", states: ["claimed"] },
	{ label: "Done", states: ["completed"] },
	{ label: "Dropped", states: ["failed", "canceled"] },
];

/** The task a teammate holds now, if any. */
export const holding = (team: Team, number: number) =>
	team.tasks.find((t) => t.state === "claimed" && t.holder === number) ?? null;
