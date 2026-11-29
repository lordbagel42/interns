import { awaitWithContext } from "@earendil-works/chord/context";
import { type ConversationId, defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";

/** Seconds a bash command may run when it sets no timeout of its own, so a hung command can't eat a whole shift. */
export const BASH_TIMEOUT_S = 300;

/**
 * Tool calls across a front desk shutdown. While the front desk drains for a deploy, a tool call that has not started
 * waits at the gate, and the shutdown leaves it unstarted, so the next front desk runs it from the start instead of
 * reporting it as interrupted. Calls already running finish first. `passes` lets a conversation's calls through anyway,
 * such as a senior engineer's, whose review a running intern tool call is waiting on.
 */
export const makeDrain = (passes: (conversationId: ConversationId) => Promise<boolean>) => {
	/** Tool tasks past the gate and not yet settled. */
	const running = new Set<number>();
	let draining = false;
	const never = new Promise<never>(() => {});

	const extension = defineExtension({
		name: "drain",
		hooks: [
			hook(ToolTask, {
				beforeTool: async (call, api, context) => {
					// Rejects when the Harness closes, which leaves the call unstarted for the next front desk.
					if (draining && !(await passes(api.conversationId))) await awaitWithContext(never, context);
					running.add(api.taskId);
					if (call.name === "bash" && call.arguments.timeout === undefined)
						return { arguments: { ...call.arguments, timeout: BASH_TIMEOUT_S } };
					return undefined;
				},
				afterTool: (_call, _result, api) => {
					running.delete(api.taskId);
					return undefined;
				},
			}),
		],
	});

	/** Holds new tool calls and waits up to `ms` for running ones to finish; resolves to how many still run. */
	const drain = async (ms: number) => {
		draining = true;
		const deadline = Date.now() + ms;
		while (running.size > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
		return running.size;
	};

	return { extension, drain, running: () => running.size };
};
