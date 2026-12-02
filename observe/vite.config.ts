import { svelte } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// One self-contained dist/index.html, which server/main.ts serves for every page.
export default defineConfig({
	plugins: [tailwindcss(), svelte(), viteSingleFile()],
	server: { proxy: { "/api": "http://localhost:3002" } },
});
