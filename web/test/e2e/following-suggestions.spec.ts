import { expect, type Page, type Route } from "@playwright/test";
import { deferred } from "../deferred";
import { test } from "./webApp";
import { downloaderSettings, jobFixture, watchedSearch } from "./fixtures";
import { authenticate } from "./auth";
import {
  chooseWatchAction,
  openAddWatch,
  openWatches,
  watchMenu,
} from "./watchesView";

/** A route the test answers later, so the UI can be checked mid-request. */
function held() {
  const answer = deferred<(route: Route) => Promise<void>>();
  const requested = deferred<void>();
  return {
    requested: requested.promise,
    release: answer.resolve,
    handle: async (route: Route) => {
      requested.resolve();
      await (
        await answer.promise
      )(route);
    },
  };
}

function suggestion(artist: string) {
  return {
    artist,
    source: "hitomi",
    query: `artist:${artist}`,
    downloads: 3,
    liked: 0,
    titles: [`${artist} gallery`],
  };
}

const watchFor = (artist: string, id: number) =>
  watchedSearch({ id, query: `artist:${artist}`, revision: 1 });

async function openFollowing(page: Page) {
  await authenticate(page);
  await page.goto("/downloader?tab=watched");
}

test("a suggested artist's Search runs on every source and Back restores Following", async ({
  page,
}) => {
  const artist = "e2e-unified";
  await page.route("**/api/watched-searches/suggestions", (route) =>
    route.fulfill({
      json: {
        items: ["Mika & Jun", artist].map((name) => ({
          artist: name,
          source: "hitomi",
          query: `artist:${name.replaceAll(" ", "_")}`,
          downloads: 4,
          liked: 0,
          titles: ["A downloaded gallery"],
        })),
      },
    })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
  await authenticate(page);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  await page.evaluate(() =>
    sessionStorage.setItem(
      "h-tosho:downloader-state",
      JSON.stringify({ tab: "watched" })
    )
  );
  await page.goto("/downloader");
  const following = page.getByRole("tab", { name: /^Following/ });
  await expect(following).toHaveAttribute("aria-selected", "true");
  await page.getByRole("radio", { name: /All finds/ }).click();

  const main = page.getByRole("main");
  const search = (name: string) =>
    page.getByRole("link", { name: `Search for ${name}`, exact: true });
  const input = page.getByRole("combobox", { name: "Search galleries" });
  const allSources = page.getByRole("radio", {
    name: "All sources",
    exact: true,
  });
  await expect(search("Mika & Jun")).toHaveAttribute(
    "href",
    "/downloader?tab=search&source=all&artist=Mika+%26+Jun"
  );
  await search(artist).scrollIntoViewIfNeeded();
  let previousScroll = -1;
  await expect
    .poll(async () => {
      const before = previousScroll;
      previousScroll = await main.evaluate((element) => element.scrollTop);
      return previousScroll === before;
    })
    .toBe(true);
  await search(artist).click();
  expect(previousScroll).toBeGreaterThan(0);
  await expect(
    page.getByRole("tab", { name: "Search", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  await expect(allSources).toBeChecked();
  await expect(input).toHaveValue(`artist:"${artist}"`);
  await expect(
    page.getByText("Unified Fixture Second", { exact: true })
  ).toBeVisible();

  await page.goBack();
  await expect(following).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => main.evaluate((element) => element.scrollTop))
    .toBe(previousScroll);
  await expect(search(artist)).toBeInViewport();

  await page.goForward();
  await expect(input).toHaveValue(`artist:"${artist}"`);
  await page.reload();
  await expect(allSources).toBeChecked();
  await expect(
    page.getByText("Unified Fixture Second", { exact: true })
  ).toBeVisible();
});

test("Suggested Follows Follow, Dismiss and Undo respond before their requests settle", async ({
  page,
}) => {
  let offered = ["e2e-suggest-ann", "e2e-suggest-bea"];
  let suggestionReads = 0;
  await page.route("**/api/watched-searches/suggestions", (route) => {
    suggestionReads++;
    return route.fulfill({ json: { items: offered.map(suggestion) } });
  });
  let watchListReads = 0;
  await page.route(
    (url) => url.pathname === "/api/watched-searches",
    (route) => {
      if (route.request().method() === "GET") watchListReads++;
      return route.fallback();
    }
  );
  const follow = held();
  await page.route("**/api/watched-searches/suggestions/follow", follow.handle);
  const dismiss = held();
  await page.route(
    "**/api/watched-searches/suggestions/dismiss",
    dismiss.handle
  );

  await openFollowing(page);
  const section = page.getByRole("region", { name: "Suggested follows" });
  const followAnn = section.getByRole("button", {
    name: "Follow e2e-suggest-ann",
  });
  const dismissBea = section.getByRole("button", {
    name: "Don’t suggest e2e-suggest-bea",
  });
  await expect(followAnn).toBeVisible();
  const manage = page.getByRole("radio", { name: /^Watches \(\d+\)/ });
  await expect(manage).toBeVisible();
  const watchCount = Number(
    /\((\d+)\)/.exec((await manage.textContent()) ?? "")?.[1]
  );
  await expect.poll(() => watchListReads).toBeGreaterThan(0);
  const readsBefore = watchListReads;

  await followAnn.click();
  await follow.requested;
  await expect(followAnn).toBeHidden();
  const suggestionReadsBeforeSettle = suggestionReads;
  offered = offered.filter((artist) => artist !== "e2e-suggest-ann");
  follow.release((route) =>
    route.fulfill({ status: 201, json: watchFor("e2e-suggest-ann", 9_101) })
  );
  await expect(
    page.getByRole("radio", { name: `Watches (${watchCount + 1})` })
  ).toBeVisible();
  await expect(
    page.getByRole("status").filter({ hasText: "Following e2e-suggest-ann" })
  ).toBeVisible();
  await expect
    .poll(() => suggestionReads)
    .toBeGreaterThan(suggestionReadsBeforeSettle);
  await expect(followAnn).toBeHidden();
  expect(watchListReads).toBe(readsBefore);

  await dismissBea.click();
  await dismiss.requested;
  await expect(dismissBea).toBeHidden();
  offered = offered.filter((artist) => artist !== "e2e-suggest-bea");
  dismiss.release((route) => route.fulfill({ json: { ok: true } }));
  const hidden = page
    .getByRole("status")
    .filter({ hasText: "Suggestion hidden" });
  await expect(hidden).toBeVisible();

  const undo = held();
  await page.unroute("**/api/watched-searches/suggestions/dismiss");
  await page.route("**/api/watched-searches/suggestions/dismiss", undo.handle);
  await hidden.getByRole("button", { name: "Undo", exact: true }).click();
  await undo.requested;
  await expect(dismissBea).toBeVisible();
  offered = [...offered, "e2e-suggest-bea"];
  const readsBeforeUndo = suggestionReads;
  undo.release((route) => route.fulfill({ json: { ok: true } }));
  await expect.poll(() => suggestionReads).toBeGreaterThan(readsBeforeUndo);
  await expect(dismissBea).toBeVisible();

  const unfollow = held();
  await page.route("**/api/watched-searches/9101", unfollow.handle);
  await page
    .getByRole("status")
    .filter({ hasText: "Following e2e-suggest-ann" })
    .getByRole("button", { name: "Undo", exact: true })
    .click();
  await unfollow.requested;
  await expect(followAnn).toBeVisible();
  await expect(
    page.getByRole("radio", { name: `Watches (${watchCount})` })
  ).toBeVisible();
  offered = ["e2e-suggest-ann", ...offered];
  unfollow.release((route) => route.fulfill({ json: { ok: true } }));
  await expect(followAnn).toBeVisible();
  expect(watchListReads).toBe(readsBefore);
});

test("clicking a message and using Undo leave the add form open", async ({
  page,
}) => {
  let dismissed = false;
  await page.route("**/api/watched-searches/suggestions", (route) =>
    route.fulfill({ json: { items: dismissed ? [] : [suggestion("Bea")] } })
  );
  await page.route("**/api/watched-searches/suggestions/dismiss", (route) => {
    dismissed = route.request().postDataJSON().dismissed;
    return route.fulfill({ json: { ok: true } });
  });
  await openFollowing(page);
  const dismiss = page.getByRole("button", { name: "Don’t suggest Bea" });
  await dismiss.click();
  const message = page.getByText("Suggestion hidden", { exact: true });
  await expect(message).toBeVisible();
  await openWatches(page);
  const form = await openAddWatch(page);
  await message.click();
  await page.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(message).toBeHidden();
  await expect(form).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dismiss).toBeVisible();
});

test("A failed Suggested Follow action restores the suggestion and watch list", async ({
  page,
}) => {
  await page.route("**/api/watched-searches/suggestions", (route) =>
    route.fulfill({
      json: { items: [suggestion("e2e-suggest-cal")] },
    })
  );
  const follow = held();
  await page.route("**/api/watched-searches/suggestions/follow", follow.handle);
  const dismiss = held();
  await page.route(
    "**/api/watched-searches/suggestions/dismiss",
    dismiss.handle
  );

  await openFollowing(page);
  const section = page.getByRole("region", { name: "Suggested follows" });
  const followCal = section.getByRole("button", {
    name: "Follow e2e-suggest-cal",
  });
  await expect(followCal).toBeVisible();
  const manage = page.getByRole("radio", { name: /^Watches \(\d+\)/ });
  const watchLabel = (await manage.textContent()) ?? "";

  await followCal.click();
  await follow.requested;
  await expect(followCal).toBeHidden();
  follow.release((route) =>
    route.fulfill({ status: 500, json: { error: "Follow fixture failed" } })
  );
  await expect(followCal).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Follow fixture failed" })
  ).toBeVisible();
  await expect(manage).toHaveText(watchLabel);

  const dismissCal = section.getByRole("button", {
    name: "Don’t suggest e2e-suggest-cal",
  });
  await dismissCal.click();
  await dismiss.requested;
  await expect(dismissCal).toBeHidden();
  dismiss.release((route) =>
    route.fulfill({ status: 500, json: { error: "Dismiss fixture failed" } })
  );
  await expect(dismissCal).toBeVisible();
  await expect(
    page.getByRole("alert").filter({ hasText: "Dismiss fixture failed" })
  ).toBeVisible();
});

test("Watched keeps large saved lists cheap and follows checks promptly", async ({
  page,
}) => {
  test.setTimeout(60_000);
  const watches = Array.from({ length: 52 }, (_, index) =>
    watchedSearch({
      id: index + 1000,
      query: `artist:performance_${index}`,
      nextCheckAt: "2026-11-16T12:15:00Z",
      lastNewCount: 20,
      lastResults: Array.from({ length: 20 }, (_result, find) => ({
        galleryId: `sample-${index}-${find}`,
        title: `Saved find ${index}-${find}`,
        pageCount: 28,
        url: "https://example.com/gallery",
      })),
    })
  );
  let jobsRequests = 0;
  let active = false;
  let activeRequests = 0;
  const listings: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === "/api/watched-searches") listings.push(pathname);
  });
  await page.route(
    (url) => url.pathname === "/api/watched-searches",
    (route) =>
      route.fulfill({
        json:
          new URL(route.request().url()).searchParams.get("includeResults") ===
          "false"
            ? watches.map(({ lastResults: _, ...watch }) => watch)
            : watches,
      })
  );
  await page.route("**/api/jobs", (route) => {
    jobsRequests++;
    if (!active) return route.fulfill({ json: [] });
    activeRequests++;
    const completed = activeRequests >= 3;
    return route.fulfill({
      json: [
        jobFixture({
          id: 9000,
          type: "check-watched-searches",
          status: completed ? "completed" : "running",
          progressCurrent: completed ? 52 : activeRequests,
          progressTotal: 52,
          result: completed
            ? { newGalleries: 3, failed: 0, processed: 52 }
            : null,
          finishedAt: completed ? new Date().toISOString() : null,
        }),
      ],
    });
  });
  await page.route("**/api/watched-searches/check", (route) => {
    active = true;
    return route.fulfill({ json: { id: 9000 } });
  });
  await authenticate(page);
  await page.clock.install();
  await page.goto("/downloader?tab=watched");
  const manage = page.getByRole("radio", {
    name: "Watches (52)",
    exact: true,
  });
  await expect(manage).toBeVisible();
  await expect(page.getByRole("radio", { name: /^Inbox \(/ })).toBeVisible();
  await expect.poll(() => jobsRequests).toBeGreaterThan(0);
  await expect(page.locator("[data-watched-search-id]")).toHaveCount(0);
  const initialRequests = jobsRequests;
  await page.clock.fastForward(8000);
  expect(jobsRequests).toBe(initialRequests);
  await manage.click();
  await openAddWatch(page);
  await page.keyboard.press("Escape");
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      )
  );
  await expect(
    page.locator('a[href="https://example.com/gallery"]')
  ).toHaveCount(0);
  const rows = page.locator("[data-watched-search-id]");
  await expect(rows).toHaveCount(52);
  const beforeIdle = listings.length;
  const beforeJobs = jobsRequests;
  await page.clock.fastForward(31_000);
  await expect.poll(() => jobsRequests).toBeGreaterThan(beforeJobs);
  expect(listings.slice(beforeIdle)).toEqual([]);
  await expect(rows.first()).toHaveCSS("content-visibility", "auto");
  const siblingChanges = await rows.nth(1).evaluateHandle((sibling) => {
    const changes: string[] = [];
    const observer = new MutationObserver((records) => {
      for (const record of records)
        changes.push(record.attributeName ?? record.type);
    });
    observer.observe(sibling, {
      subtree: true,
      childList: true,
      attributes: true,
    });
    return () => {
      observer.disconnect();
      return changes;
    };
  });
  const finds = page.getByRole("button", {
    name: "Show 20 latest finds for artist:performance_0",
    exact: true,
  });
  await finds.click();
  await expect(
    page.getByRole("link", { name: /Saved find 0-0/ })
  ).toBeVisible();
  expect(
    await page.locator('a[href="https://example.com/gallery"]').count()
  ).toBe(20);
  await page
    .getByRole("button", {
      name: "Hide 20 latest finds for artist:performance_0",
      exact: true,
    })
    .click();
  await expect(
    page.locator('a[href="https://example.com/gallery"]')
  ).toHaveCount(0);
  await chooseWatchAction(page, watchMenu(rows.first()), "Edit watch");
  await expect(rows.first().getByLabel("Watch name")).toBeVisible();
  await rows.first().getByRole("button", { name: "Cancel edit" }).click();
  expect(await siblingChanges.evaluate((finish) => finish())).toEqual([]);
  await siblingChanges.dispose();
  expect(listings.slice(beforeIdle)).toEqual([]);
  await page.getByRole("radio", { name: /^Inbox \(/ }).click();
  await expect(page.locator("[data-watched-search-id]")).toHaveCount(0);
  await page.getByRole("button", { name: "Check now", exact: true }).click();
  await expect(page.getByText(/Checking \d+ of 52 watches/)).toBeVisible();
  const beforeSettle = listings.length;
  await expect(page.getByText(/^Checked .+ · 3 new/)).toBeVisible({
    timeout: 10_000,
  });
  await expect(
    page.getByRole("button", { name: "Check now", exact: true })
  ).toBeEnabled();
  await expect
    .poll(() => listings.slice(beforeSettle))
    .toContain("/api/watched-searches");
  await page.getByRole("tab", { name: "Search", exact: true }).click();
  const requestsAfterLeaving = jobsRequests;
  await page.clock.fastForward(3000);
  expect(jobsRequests).toBe(requestsAfterLeaving);
});
