import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// One self-contained dist/index.html, which server.mjs serves for every page on an intern's desk.
export default defineConfig({ plugins: [react(), viteSingleFile()] });
