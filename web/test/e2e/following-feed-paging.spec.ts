import { expect, type Request } from "@playwright/test";
import { test } from "./webApp";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../../server/src/contracts/following";

const TOTALS = { inbox: 30, history: 40 } as const;

function feedResponse(url: URL): WatchedGalleryFeed {
  const view = url.searchParams.get("view") === "history" ? "history" : "inbox";
  const offset = Number(url.searchParams.get("offset") ?? 0);
  const limit = Number(url.searchParams.get("limit") ?? 12);
  const total = TOTALS[view];
  const count = Math.max(0, Math.min(limit, total - offset));
  const label = view === "inbox" ? "Inbox" : "All";
  const items = Array.from({ length: count }, (_, i): WatchedNewGallery => ({
    source: "hitomi",
    galleryId: `${view}-${offset + i}`,
    title: `${label} find #${String(offset + i).padStart(2, "0")}`,
    query: "artist:paging",
    watchLabel: "artist:paging",
    watchRemoved: false,
    foundAt: "2026-12-01T00:00:00Z",
    searchId: 1,
    artists: [],
    reviewedAt: view === "history" ? "2026-12-02T00:00:00Z" : null,
  }));
  return {
    items,
    total,
    inboxCount: TOTALS.inbox,
    historyCount: TOTALS.history,
    betterEditionCount: 0,
    watches: [],
  };
}

const feedRequest = (request: Request) => {
  const url = new URL(request.url());
  return url.pathname === "/api/watched-searches/feed" &&
    url.searchParams.get("limit") === "12"
    ? url
    : null;
};

test("Following keeps the current finds on screen while paging and filtering", async ({
  page,
}) => {
  await expect(
    await page.request.post("/api/auth/login", {
      data: { username: "upgrade-test", password: "upgrade-test-password" },
    })
  ).toBeOK();
  const requested: string[] = [];
  let releaseHistory!: () => void;
  const historyHeld = new Promise<void>((resolve) => {
    releaseHistory = resolve;
  });
  await page.route(
    (url) => url.pathname === "/api/watched-searches/feed",
    async (route) => {
      const url = feedRequest(route.request());
      if (!url)
        return route.fulfill({
          json: feedResponse(new URL(route.request().url())),
        });
      requested.push(
        `${url.searchParams.get("view")}@${url.searchParams.get("offset")}`
      );
      if (url.searchParams.get("view") === "history") await historyHeld;
      return route.fulfill({ json: feedResponse(url) });
    }
  );
  // Record any loading skeleton the moment it mounts, however briefly.
  await page.addInitScript(() => {
    const flags = window as unknown as { feedSkeletons: number };
    flags.feedSkeletons = 0;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (
            node instanceof Element &&
            (node.matches('[aria-label="Loading discoveries"]') ||
              node.querySelector('[aria-label="Loading discoveries"]'))
          )
            flags.feedSkeletons++;
    }).observe(document, { childList: true, subtree: true });
  });
  const skeletons = () =>
    page.evaluate(
      () => (window as unknown as { feedSkeletons: number }).feedSkeletons
    );

  await page.goto("/downloader?tab=watched");
  await expect(page.getByText("Inbox find #00", { exact: true })).toBeVisible();
  // The first load may show a skeleton; nothing after it should.
  const firstLoadSkeletons = await skeletons();

  // Page 2 is fetched ahead while page 1 is read, so stepping to it needs no request.
  await expect.poll(() => requested).toContain("inbox@12");
  const beforeStep = requested.length;
  await page
    .getByRole("navigation", { name: "Pages" })
    .getByRole("button", { name: "2", exact: true })
    .click();
  await expect(page.getByText("Inbox find #12", { exact: true })).toBeVisible();
  expect(requested.slice(beforeStep)).not.toContain("inbox@12");

  // Another view keeps page 2's finds up until its own finds arrive.
  await page.getByRole("radio", { name: /^All finds/ }).click();
  await expect.poll(() => requested).toContain("history@0");
  await expect(page.getByText("Inbox find #12", { exact: true })).toBeVisible();
  releaseHistory();
  await expect(page.getByText("All find #00", { exact: true })).toBeVisible();
  await expect(page.getByText("Inbox find #12", { exact: true })).toHaveCount(
    0
  );

  expect(await skeletons()).toBe(firstLoadSkeletons);
});
