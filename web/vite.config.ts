import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";

/** Inlined into the bundle so the sidebar shows the version without a startup request. */
const appVersion = (() => {
  try {
    const pkg: unknown = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8")
    );
    const version =
      pkg && typeof pkg === "object" && "version" in pkg
        ? pkg.version
        : undefined;
    return typeof version === "string" ? version : null;
  } catch {
    return null;
  }
})();

export default defineConfig({
  plugins: [react(), tailwindcss()],
  define: { HTOSHO_APP_VERSION: JSON.stringify(appVersion) },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
      // Doujin cover media proxy (Hitomi CDN requires a hitomi.la Referer).
      "/media": {
        target: "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            // Higher priority claims shared deps (e.g. react/jsx-runtime) before lower groups pull them in.
            {
              name: "react-vendor",
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 4,
            },
            {
              name: "router-query",
              test: /node_modules[\\/](react-router|@tanstack[\\/]react-query)[\\/]/,
              priority: 3,
            },
            // Button asChild needs Slot at startup. Let Rolldown split the remaining
            // Radix modules by usage so Switch never pulls dialog code into Libraries.
            {
              name: "radix-slot",
              test: /node_modules[\\/]@radix-ui[\\/]react-(slot|compose-refs)[\\/]/,
              priority: 2,
            },
          ],
        },
      },
    },
  },
});
