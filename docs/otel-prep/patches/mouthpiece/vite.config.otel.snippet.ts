/**
 * Merge into `/Users/jacobfinch/orca/projects/dev-whisper/vite.config.ts`.
 *
 * Proxies `/otel/v1/traces` -> `http://127.0.0.1:4318/v1/traces` during local
 * dev (`vite` on :1420 or `dev:mock` on :1430) ONLY when `VITE_REWIND_OTEL_ENABLED === '1'`.
 */
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const host = process.env.TAURI_DEV_HOST;
const tauriConf = JSON.parse(
  readFileSync(new URL("./src-tauri/tauri.conf.json", import.meta.url), "utf8"),
);
const productionCsp: string = tauriConf.app.security.csp;

const otelTarget = (
  process.env.OTEL_EXPORTER_OTLP_ENDPOINT || "http://127.0.0.1:4318"
).replace(/\/+$/, "");

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    proxy:
      process.env.VITE_REWIND_OTEL_ENABLED === "1"
        ? {
            "/otel/v1/traces": {
              target: otelTarget,
              changeOrigin: true,
              rewrite: (path: string) => path.replace(/^\/otel/, ""),
            },
          }
        : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  preview: {
    headers: process.env.DW_CSP ? { "Content-Security-Policy": productionCsp } : {},
  },
}));
