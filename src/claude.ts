/** Claude, reached with a Claude Code OAuth token (`claude setup-token`): the senior engineer. */
import { withSpan } from "./telemetry.ts";

export const askClaude = async (
	token: string,
	request: {
		readonly model: "claude-sonnet-5-5" | "claude-opus-5-5";
		readonly system: string;
		readonly content: string | ReadonlyArray<unknown>;
		readonly maxTokens: number;
		readonly timeoutMs: number;
	},
): Promise<{ ok: true; text: string } | { ok: false; error: string }> =>
	withSpan("llm.claude", { "llm.provider": "anthropic", "llm.model": request.model }, async () => {
		const res = await fetch("https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"anthropic-version": "2023-06-01",
				"anthropic-beta": "oauth-2025-04-20",
				"content-type": "application/json",
			},
			body: JSON.stringify({
				model: request.model,
				max_tokens: request.maxTokens,
				// Claude Code tokens only work for requests that identify as Claude Code.
				system: [
					{ type: "text", text: "You are Claude Code, Anthropic's official CLI for Claude." },
					{ type: "text", text: request.system },
				],
				messages: [{ role: "user", content: request.content }],
			}),
			signal: AbortSignal.timeout(request.timeoutMs),
		});
		const body = (await res.json().catch(() => ({}))) as {
			content?: Array<{ type: string; text?: string }>;
			error?: { message?: string };
		};
		if (!res.ok) return { ok: false, error: `${res.status}: ${body.error?.message ?? "no reason"}` };
		return {
			ok: true,
			text: body.content?.flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join("\n") ?? "",
		};
	});
