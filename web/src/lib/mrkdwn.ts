/** Slack mrkdwn, just enough of it, as escaped HTML: code, bold, italics, links, mentions and common emoji. */
const EMOJI: Record<string, string> = {
	tada: "🎉",
	white_check_mark: "✅",
	heavy_check_mark: "✔️",
	x: "❌",
	eyes: "👀",
	fire: "🔥",
	rocket: "🚀",
	warning: "⚠️",
	thinking_face: "🤔",
	sweat_smile: "😅",
	joy: "😂",
	pray: "🙏",
	wave: "👋",
	sob: "😭",
	skull: "💀",
	thumbsup: "👍",
	"+1": "👍",
	heart: "❤️",
	sparkles: "✨",
	camera: "📷",
	ok_hand: "👌",
	smile: "😄",
	slightly_smiling_face: "🙂",
};

const escapeHtml = (s: string) =>
	s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const LINK = 'class="text-brand underline-offset-3 hover:underline" target="_blank" rel="noreferrer"';

const inline = (s: string) => {
	const codes: string[] = [];
	return s
		.replace(/`([^`\n]+)`/g, (_, c: string) => `\uE000${codes.push(c) - 1}\uE001`)
		.replace(/&lt;(https?:\/\/[^|&\s]+)\|([^&]+?)&gt;/g, `<a href="$1" ${LINK}>$2</a>`)
		.replace(/&lt;(https?:\/\/[^&\s]+)&gt;/g, `<a href="$1" ${LINK}>$1</a>`)
		.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, `$1<a href="$2" ${LINK}>$2</a>`)
		.replace(/&lt;@[A-Z0-9]+&gt;/g, '<span class="text-brand">@someone</span>')
		.replace(/&lt;#[A-Z0-9]+\|([^&]+)&gt;/g, "#$1")
		.replace(/\*\*([^*\n]+)\*\*/g, '<b class="font-semibold">$1</b>')
		.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/gm, '$1<b class="font-semibold">$2</b>')
		.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/gm, "$1<i>$2</i>")
		.replace(/:([a-z0-9_+-]+):/g, (m, n: string) => EMOJI[n] ?? m)
		.replace(
			/\uE000(\d+)\uE001/g,
			(_, i: string) => `<code class="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">${codes[Number(i)]}</code>`,
		);
};

export const mrkdwn = (text: string) =>
	escapeHtml(text)
		.split("```")
		.map((part, i) =>
			i % 2
				? `<pre class="my-2 overflow-x-auto rounded-lg border bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap">${part.replace(/^[a-z]*\n/, "").trim()}</pre>`
				: inline(part),
		)
		.join("");
