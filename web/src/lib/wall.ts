/** One entry as GET /api/wall returns it. */
export type FormerIntern = {
	number: number;
	name: string;
	/** Their face, the same picture as their Slack avatar and badge photo. */
	portrait: string;
	school: string;
	status: "working" | "fired" | "retired" | "on_leave";
	jobTitle: string | null;
	mood: "smug" | "fine" | "panicking" | "failed" | null;
	lastWords: string | null;
	hiredAt: number;
	firedAt: number | null;
	tenureMs: number;
	rehires: number;
	/** The coordinator's number for everyone on a team; null for an intern who worked alone. */
	team: number | null;
	/** When the current stint began, while working. */
	clockedInAt: number | null;
	slack: string | null;
};

export const MOODS = {
	smug: { label: "Smug", tone: "border-emerald-500/30 bg-emerald-500/10 text-emerald-400" },
	fine: { label: "Fine", tone: "border-border bg-muted text-muted-foreground" },
	panicking: { label: "Panicking", tone: "border-amber-500/30 bg-amber-500/10 text-amber-400" },
	failed: { label: "Let go with cause", tone: "border-destructive/40 bg-destructive/10 text-destructive" },
} as const;

export type Stats = {
	hired: number;
	averageMs: number | null;
	fastest: FormerIntern | null;
	employeeOfTheMonth: FormerIntern | null;
};

export const stats = (all: FormerIntern[]): Stats => {
	const gone = all.filter((i) => i.status !== "working" && i.firedAt !== null);
	let fastest: FormerIntern | null = null;
	for (const i of gone) if (!fastest || i.tenureMs < fastest.tenureMs) fastest = i;
	let employeeOfTheMonth: FormerIntern | null = null;
	for (const i of all) if (i.rehires > (employeeOfTheMonth?.rehires ?? 0)) employeeOfTheMonth = i;
	return {
		hired: all.length,
		averageMs: gone.length ? gone.reduce((n, i) => n + i.tenureMs, 0) / gone.length : null,
		fastest,
		employeeOfTheMonth,
	};
};

/** "Led a team of 3" or "On Ada's team", for interns who worked on a team. */
export const teamNotes = (all: FormerIntern[]) => {
	const size = new Map<number, number>();
	for (const i of all) if (i.team !== null) size.set(i.team, (size.get(i.team) ?? 0) + 1);
	const notes = new Map<number, string>();
	for (const i of all) {
		if (i.team === null || (size.get(i.team) ?? 0) < 2) continue;
		const lead = all.find((x) => x.number === i.team);
		notes.set(i.number, i.number === i.team ? `Led a team of ${size.get(i.team)}` : `On ${lead?.name ?? "a"}'s team`);
	}
	return notes;
};
