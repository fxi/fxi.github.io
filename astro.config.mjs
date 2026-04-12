import { defineConfig } from "astro/config";
import { loadEnv } from "vite";
import react from "@astrojs/react";
import mdx from "@astrojs/mdx";

// loadEnv reads .env before Vite processes it, so process.env isn't populated yet
const env = loadEnv(process.env.NODE_ENV ?? "development", process.cwd(), "");

export default defineConfig({
  integrations: [react(), mdx()],
  site: "https://fxi.io",
  base: "/",
  vite: {
    define: {
      "import.meta.env.PUBLIC_MAPTILER_KEY": JSON.stringify(
        env.MAPTILER_KEY ?? process.env.MAPTILER_KEY ?? "",
      ),
      "import.meta.env.PUBLIC_HEATMAP_URL": JSON.stringify(
        env.PUBLIC_HEATMAP_URL ?? process.env.PUBLIC_HEATMAP_URL ?? "",
      ),
    },
    optimizeDeps: {
      // Force Vite to pre-bundle react-dom/client so esbuild can properly
      // resolve its conditional CJS require and expose named exports (createRoot etc.)
      include: ["react", "react-dom", "react-dom/client"],
      // pmtiles is a dynamic import (client-only); exclude it from pre-bundling
      // so it doesn't perturb the rest of the dep graph
      exclude: ["pmtiles"],
    },
  },
});
