import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";

/** Model requests streaming at once. Each costs a TLS connection and steady CPU; a big team on one shared vCPU starves the front desk. */
const MAX_REQUESTS = 12;
/** A request whose response never came back (aborted, crashed) gives its slot up after this long. */
const HOLD_MS = 5 * 60_000;

/**
 * Lets at most MAX_REQUESTS model requests stream at once across every intern; the rest wait their turn before they
 * start. A slot is held from `beforeRequest` to `afterResponse`, keyed by task, so a retry of the same generation reuses
 * its slot.
 */
export const makeThrottle = () => {
	const holding = new Map<number, ReturnType<typeof setTimeout>>();
	const queue: Array<() => void> = [];
	let active = 0;
	const release = (taskId: number) => {
		const timer = holding.get(taskId);
		if (timer === undefined) return;
		clearTimeout(timer);
		holding.delete(taskId);
		// A waiting request takes the slot over; otherwise it frees up.
		const next = queue.shift();
		if (next) next();
		else active--;
	};
	const acquire = async (taskId: number) => {
		if (holding.has(taskId)) return;
		if (active < MAX_REQUESTS) active++;
		else await new Promise<void>((resolve) => queue.push(resolve));
		holding.set(
			taskId,
			setTimeout(() => release(taskId), HOLD_MS),
		);
	};
	return defineExtension({
		name: "throttle",
		hooks: [
			hook(GenerationTask, {
				beforeRequest: async (_request, api) => {
					await acquire(api.taskId);
					return undefined;
				},
				afterResponse: (_message, api) => release(api.taskId),
			}),
		],
	});
};
