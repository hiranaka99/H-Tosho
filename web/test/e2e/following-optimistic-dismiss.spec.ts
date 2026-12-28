import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../../server/src/contracts/following";
import { authenticate } from "./auth";

/** Thirty unreviewed finds, all found together, so only their order places them. */
const FINDS = Array.from({ length: 30 }, (_, i): WatchedNewGallery => ({
  source: "hitomi",
  galleryId: `find-${i}`,
  title: `Triage find #${String(i).padStart(2, "0")}`,
  query: "artist:triage",
  watchLabel: "artist:triage",
  watchRemoved: false,
  foundAt: "2026-12-01T00:00:00Z",
  searchId: 1,
  artists: [],
  reviewedAt: null,
}));

/** A stand-in for the server: the feed always reflects the reviews it has answered. */
function feedServer() {
  const reviewed = new Set<string>();
  const feed = (url: URL): WatchedGalleryFeed => {
    const history = url.searchParams.get("view") === "history";
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const limit = Number(url.searchParams.get("limit") ?? 12);
    const all = FINDS.map((find) => ({
      ...find,
      reviewedAt: reviewed.has(find.galleryId) ? "2026-12-02T00:00:00Z" : null,
    }));
    const listed = history ? all : all.filter((find) => !find.reviewedAt);
    const inboxCount = all.filter((find) => !find.reviewedAt).length;
    return {
      items: listed.slice(offset, offset + limit),
      total: listed.length,
      inboxCount,
      historyCount: all.length,
      watches: [],
    };
  };
  /** Review requests in arrival order; each waits until the test answers it. */
  const reviews: {
    body: { items: { galleryId: string }[]; reviewed: boolean };
    answer: (ok: boolean) => Promise<void>;
  }[] = [];
  let taken = 0;
  const nextReview = async () => {
    const index = taken++;
    await expect.poll(() => reviews.length).toBeGreaterThan(index);
    return reviews[index];
  };
  return {
    feed,
    reviews,
    /** Waits for the review request after the ones already taken. */
    nextReview,
    handleReview: async (route: Route) => {
      const body = route.request().postDataJSON() as {
        items: { galleryId: string }[];
        reviewed: boolean;
      };
      await new Promise<void>((resolve) => {
        reviews.push({
          body,
          answer: async (ok) => {
            if (ok)
              for (const item of body.items)
                if (body.reviewed) reviewed.add(item.galleryId);
                else reviewed.delete(item.galleryId);
            await route.fulfill(
              ok
                ? { json: { ok: true } }
                : { status: 500, json: { error: "Review store unavailable" } }
            );
            resolve();
          },
        });
      });
    },
  };
}

/** The finds on screen, in order, by their review buttons. */
async function cardTitles(page: Page) {
  const labels = await page
    .locator("[data-feed-card] [data-review-action]")
    .evaluateAll((buttons) =>
      buttons.map((button) => button.getAttribute("aria-label") ?? "")
    );
  return labels.map((label) => label.replace(/^Dismiss /, ""));
}

const dismissButton = (page: Page, n: number) =>
  page.getByRole("button", {
    name: `Dismiss Triage find #${String(n).padStart(2, "0")}`,
    exact: true,
  });

test("Following Inbox dismisses, undoes and rolls back before the server answers", async ({
  page,
}) => {
  await authenticate(page);
  const server = feedServer();
  const history = Promise.withResolvers<void>();
  await page.route(
    (url) => url.pathname === "/api/watched-searches/feed",
    async (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("view") === "history") await history.promise;
      await route.fulfill({ json: server.feed(url) });
    }
  );
  await page.route(
    (url) => url.pathname === "/api/watched-searches/review",
    server.handleReview
  );

  await page.goto("/downloader?tab=watched");
  const inboxView = page.getByRole("radio", { name: /^Inbox/ });
  const followingTab = page.getByRole("tab", { name: /^Following/ });
  await expect(inboxView).toHaveText("Inbox (30)");
  await expect(followingTab).toHaveText("Following (30)");
  await expect(dismissButton(page, 11)).toBeVisible();
  // Page 2 is prefetched while page 1 is read.
  const pager = page.getByRole("navigation", { name: "Pages" });

  // `d` dismisses #03: the card leaves, the count drops, Undo shows and focus
  // moves to #04, all while the request is still waiting for its answer.
  await dismissButton(page, 3).focus();
  await page.keyboard.press("d");
  const dismissal = await server.nextReview();
  expect(dismissal.body).toMatchObject({
    reviewed: true,
    items: [{ galleryId: "find-3" }],
  });
  await expect(dismissButton(page, 3)).toHaveCount(0);
  await expect(inboxView).toHaveText("Inbox (29)");
  await expect(followingTab).toHaveText("Following (29)");
  await expect(dismissButton(page, 4)).toBeFocused();
  // The page fills from the prefetched next page.
  await expect(dismissButton(page, 12)).toBeVisible();
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  await expect(undo).toBeVisible();

  // Undo, still before the server answered, puts #03 back where it was.
  await undo.click();
  await expect(dismissButton(page, 3)).toBeVisible();
  await expect(inboxView).toHaveText("Inbox (30)");
  expect((await cardTitles(page)).slice(0, 5)).toEqual([
    "Triage find #00",
    "Triage find #01",
    "Triage find #02",
    "Triage find #03",
    "Triage find #04",
  ]);
  await expect(dismissButton(page, 12)).toHaveCount(0);
  // The two requests reach the server in the order they were made.
  await dismissal.answer(true);
  const restore = await server.nextReview();
  expect(restore.body).toMatchObject({
    reviewed: false,
    items: [{ galleryId: "find-3" }],
  });
  await restore.answer(true);
  await expect(inboxView).toHaveText("Inbox (30)");
  await expect(dismissButton(page, 3)).toBeVisible();

  // A failed dismissal puts the card, the counts and focus back, and says why.
  await dismissButton(page, 5).click();
  const failing = await server.nextReview();
  await expect(dismissButton(page, 5)).toHaveCount(0);
  await expect(inboxView).toHaveText("Inbox (29)");
  await expect(dismissButton(page, 6)).toBeFocused();
  await failing.answer(false);
  await expect(page.getByText("Could not update Inbox")).toBeVisible();
  await expect(dismissButton(page, 5)).toBeFocused();
  await expect(inboxView).toHaveText("Inbox (30)");
  await expect(followingTab).toHaveText("Following (30)");

  // Dismissing the last card on the page moves focus to the one that took its
  // place, and stepping pages never brings the dismissed card back.
  await dismissButton(page, 11).click();
  const last = await server.nextReview();
  await expect(dismissButton(page, 11)).toHaveCount(0);
  await expect(dismissButton(page, 12)).toBeFocused();
  if (await pager.getByRole("combobox").isVisible())
    await pager.getByRole("combobox").selectOption("2");
  else await pager.getByRole("button", { name: "2", exact: true }).click();
  await expect(dismissButton(page, 13)).toBeVisible();
  await expect(dismissButton(page, 12)).toHaveCount(0);
  await expect(dismissButton(page, 11)).toHaveCount(0);
  if (await pager.getByRole("combobox").isVisible())
    await pager.getByRole("combobox").selectOption("1");
  else await pager.getByRole("button", { name: "1", exact: true }).click();
  await expect(dismissButton(page, 12)).toBeVisible();
  await expect(dismissButton(page, 11)).toHaveCount(0);
  await last.answer(true);
  await expect(inboxView).toHaveText("Inbox (29)");
  await expect(dismissButton(page, 11)).toHaveCount(0);

  // Another view keeps these finds on screen until its own arrive.
  await page.getByRole("radio", { name: /^All finds/ }).click();
  await expect(page.getByRole("radio", { name: /^All finds/ })).toBeChecked();
  await expect(dismissButton(page, 12)).toBeVisible();
  await expect(page.getByLabel("Loading discoveries")).toHaveCount(0);
  history.resolve();
  await expect(
    page.getByText("Triage find #11", { exact: true })
  ).toBeVisible();
});
