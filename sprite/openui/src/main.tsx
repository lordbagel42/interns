import { library, ThemeProvider } from "@openuidev/dashboard-library";
import { type OpenUIError, Renderer } from "@openuidev/react-lang";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

/** /sales shows sales.openui; / shows index.openui. */
const page = decodeURIComponent(location.pathname.replace(/^\/+|\/+$/g, "")) || "index";

/** Query() calls go to the desk's server, which runs the matching export of tools.mjs. */
const toolProvider = {
	async callTool({ name, arguments: args }: { name: string; arguments?: Record<string, unknown> }) {
		const res = await fetch(`/_openui/tools/${encodeURIComponent(name)}`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(args ?? {}),
		});
		const body = (await res.json()) as { result?: unknown; error?: string };
		return res.ok
			? { content: [{ type: "text", text: JSON.stringify(body.result) }] }
			: { content: [{ type: "text", text: body.error ?? `HTTP ${res.status}` }], isError: true };
	},
};

function App() {
	const [source, setSource] = useState<string | null>(null);
	const [missing, setMissing] = useState<string>();
	const [errors, setErrors] = useState<OpenUIError[]>([]);

	// The intern edits the file while people watch; pick up each change.
	useEffect(() => {
		let last: string | undefined;
		const load = async () => {
			const res = await fetch(`/_openui/program?page=${encodeURIComponent(page)}`).catch(() => undefined);
			if (!res) return;
			const body = (await res.json()) as { source?: string; error?: string };
			if (body.source === undefined) return setMissing(body.error ?? "Nothing here yet.");
			setMissing(undefined);
			if (body.source === last) return;
			last = body.source;
			setSource(body.source);
		};
		load();
		const timer = setInterval(load, 2000);
		return () => clearInterval(timer);
	}, []);

	if (missing) return <p className="note">{missing}</p>;
	return (
		<ThemeProvider mode="dark">
			<Renderer response={source} library={library} toolProvider={toolProvider} onError={setErrors} />
			{errors.length > 0 && (
				<ul className="errors" aria-label="OpenUI errors">
					{errors.map((e) => (
						<li key={`${e.code}:${e.statementId}:${e.message}`}>
							<b>{e.statementId ?? e.code}</b> {e.message}
						</li>
					))}
				</ul>
			)}
		</ThemeProvider>
	);
}

createRoot(document.getElementById("root") as HTMLElement).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
