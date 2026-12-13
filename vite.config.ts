import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
// @ts-ignore - plain ESM middleware plugin
import { fileDeskApiPlugin } from "./server/vite-plugin.mjs";

export default defineConfig({
  plugins: [react(), fileDeskApiPlugin()],
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
    watch: { ignored: ["**/src-tauri/**", "**/release/**"] },
  },
  preview: { port: 1420, strictPort: true, host: "127.0.0.1" },
  clearScreen: false,
});
