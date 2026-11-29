// Writes dist/dashboards.md, the guide interns read before building a dashboard: how the desk serves one, then the OpenUI
// Lang reference for @openuidev/dashboard-library. Also puts server.mjs next to the built page.
import { copyFileSync, writeFileSync } from "node:fs";
import { library, promptOptions } from "@openuidev/dashboard-library";

const guide = `# Dashboards on your computer's URL (OpenUI)

Your computer serves live dashboards written in OpenUI Lang at its public URL, rendered with OpenUI's dashboard components.

1. Write the dashboard to /home/sprite/site/index.openui; it shows at your URL's /. Other pages work the same way: /home/sprite/site/sales.openui shows at /sales.
2. For live data, export async functions from /home/sprite/site/tools.mjs (an ES module). Query("revenue", {days: $days}, {rows: []}) calls \`export async function revenue({ days })\` and reads what it returns as JSON. They run on your computer with Node, so they can read files, query Postgres, or call APIs. Without tools.mjs, write the data into the program.
3. Serve it once: sprite_service create, name "site", cmd "node", args ["/home/sprite/.openui/server.mjs"], http_port 8080. Edits to the .openui files and tools.mjs show up on their own, without a restart. Share your URL (sprite_url).
4. Check it with agent-browser: open your URL and screenshot it. Parse errors, unknown components and failed tool calls show in a red box at the bottom of the page; agent-browser snapshot reads them as text.

The rest of this file is the OpenUI Lang reference for the dashboard components. A program is one statement per line, starting with root = Dashboard(...).

---

`;

writeFileSync(
	new URL("./dist/dashboards.md", import.meta.url),
	guide + library.prompt({ ...promptOptions, toolCalls: true, bindings: true }),
);
copyFileSync(new URL("./server.mjs", import.meta.url), new URL("./dist/server.mjs", import.meta.url));
