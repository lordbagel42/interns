/** Page-wide view state: which rows are open, and a clock that ticks while the intern works. */
export const view = $state({
	open: {} as Record<string, boolean>,
	now: Date.now(),
});

/** Opens a row (and the run around it) and scrolls it into view. */
export const reveal = (id: string, runId?: string) => {
	if (runId) view.open[runId] = true;
	view.open[id] = true;
	requestAnimationFrame(() =>
		document.getElementById(`row-${id}`)?.scrollIntoView({ behavior: "smooth", block: "center" }),
	);
};
