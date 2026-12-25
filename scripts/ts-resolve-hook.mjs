/**
 * Lightweight ESM hook for running TypeScript directly under Node.js 26's
 * built-in type stripping (no tsx/esbuild IPC startup overhead).
 * - Maps relative `.js` imports and extensionless relative imports to `.ts`/`.tsx`.
 * - Lazily transforms `.tsx` files via esbuild only when JSX is actually loaded.
 */
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

let esbuildTransform = null;
function transformTsx(source, sourcefile) {
  if (!esbuildTransform) {
    const require = createRequire(import.meta.url);
    esbuildTransform = require("esbuild").transformSync;
  }
  return esbuildTransform(source, {
    loader: "tsx",
    jsx: "automatic",
    format: "esm",
    target: "esnext",
    sourcefile,
  }).code;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (specifier.startsWith(".") || specifier.startsWith("/")) {
        if (specifier.endsWith(".js")) {
          const base = specifier.slice(0, -3);
          for (const ext of [".ts", ".tsx"]) {
            try {
              return nextResolve(`${base}${ext}`, context);
            } catch {
              // Try next candidate.
            }
          }
        } else if (!/\.[a-z0-9]+$/i.test(specifier)) {
          for (const suffix of [".ts", ".tsx", "/index.ts", "/index.tsx"]) {
            try {
              return nextResolve(`${specifier}${suffix}`, context);
            } catch {
              // Try next candidate.
            }
          }
        }
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".tsx")) {
      const filename = fileURLToPath(url);
      const source = readFileSync(filename, "utf8");
      return {
        format: "module",
        source: transformTsx(source, filename),
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});
