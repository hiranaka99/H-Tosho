import type { Page } from "@playwright/test";
import { readFileSync } from "node:fs";

/** Match code in the built JS this document fetched, including shared dependencies. */
export async function loadedChunksMatching(page: Page, pattern: RegExp) {
  const paths = await page.evaluate(() =>
    performance
      .getEntriesByType("resource")
      .map((entry) => new URL(entry.name).pathname)
      .filter((path) => /^\/assets\/[\w-]+\.js$/.test(path))
  );
  return chunksMatching(paths, pattern);
}

export function chunksMatching(paths: string[], pattern: RegExp) {
  return paths.filter((path) =>
    pattern.test(
      readFileSync(new URL(`../../dist${path}`, import.meta.url), "utf8")
    )
  );
}

/**
 * Hold back one lazy JS chunk of the built web app (by its source module's
 * name) until the test releases it, counting how often the browser asks for it.
 */
export async function holdChunk(page: Page, name: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requests = 0;
  await page.route(
    new RegExp(`/assets/${name}-[\\w-]+\\.js$`),
    async (route) => {
      requests++;
      await released;
      await route.continue();
    }
  );
  return { release, requests: () => requests };
}

/** Init script: the browser reports Data Saver, so idle-time chunk warm-ups are skipped. */
export function saveData() {
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    value: { saveData: true, effectiveType: "4g" },
  });
}
