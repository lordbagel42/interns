import path from "node:path";
import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// One self-contained dist/index.html, which the front desk serves at /interns/:key.
export default defineConfig({
	plugins: [tailwindcss(), svelte(), viteSingleFile()],
	resolve: { alias: { $lib: path.resolve("./src/lib") } },
	server: { proxy: { "/api": "http://localhost:4321" } },
});
