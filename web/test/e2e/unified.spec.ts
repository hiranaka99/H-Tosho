import { expect, test, type Page } from "@playwright/test";

// Unified-search surface over the harness's deterministic provider fixtures
// (web/test/e2e-server.ts): `artist:e2e-unified` returns one cross-provider
// duplicate (groups into a single entry with two real variants) plus one
// hitomi-only result; `artist:e2e-unified-partial` returns one hitomi result
// while the nHentai lane fails, exercising the partial-failure + scoped
// retry UX. The E-Hentai lane is not configured in the harness.

async function openUnifiedTab(page: Page) {
  await page.goto("/downloader?tab=unified");
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(5);
  await expect(tabs.nth(0)).toHaveText("Search");
  await expect(
    page.getByRole("tab", { name: "Search", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  await expect(
    page.getByRole("radio", { name: "All sources", exact: true })
  ).toBeChecked();
}

test.beforeEach(async ({ page }) => {
  // Keep third-party catalog availability independent of local UI checks.
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-10-12",
        generatedAt: "2026-10-12T00:00:00Z",
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: [],
        repeatedCount: 0,
        degradedReason: null,
        ownedKeys: [],
        dismissedKeys: [],
      },
    })
  );
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
});

async function runUnifiedQuery(page: Page, query: string) {
  await page.getByLabel("Search galleries", { exact: true }).fill(query);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator('p[role="status"]')).toContainText(/galler(y|ies)/);
}

test("unified and E-Hentai autocomplete replace the active term without submitting", async ({
  page,
}, testInfo) => {
  const requests: { source: string; query: string }[] = [];
  await page.route("**/api/doujin/suggestions", (route) => {
    const body = route.request().postDataJSON();
    requests.push(body);
    return route.fulfill({
      json: [
        {
          source: "ehentai",
          type: "artist",
          name: "Sample Artist",
          filter:
            body.source === "unified"
              ? 'artist:"Sample Artist"'
              : 'artist:"Sample Artist$"',
        },
      ],
    });
  });
  await openUnifiedTab(page);
  const input = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  await input.fill("-artist:sam");
  await expect(
    page.getByRole("option", { name: /Sample Artist/ })
  ).toBeVisible();
  await page.screenshot({
    path: `.impeccable/review/unified-autocomplete-${testInfo.project.name}.png`,
  });
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(input).toHaveValue('-artist:"Sample Artist" ');
  await expect(
    page.getByText("Search every source at once", { exact: true })
  ).toBeVisible();
  expect(requests.at(-1)).toMatchObject({
    source: "unified",
    query: "artist:sam",
  });

  await page.getByRole("tab", { name: "Search", exact: true }).click();
  await page.getByRole("radio", { name: "E-Hentai", exact: true }).click();
  const native = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  await native.fill("artist:sam");
  await expect(
    page.getByRole("option", { name: /Sample Artist/ })
  ).toBeVisible();
  await page.screenshot({
    path: `.impeccable/review/ehentai-autocomplete-${testInfo.project.name}.png`,
  });
  await page.getByRole("option", { name: /Sample Artist/ }).click();
  await expect(native).toHaveValue('artist:"Sample Artist$" ');
  expect(requests.at(-1)).toMatchObject({
    source: "ehentai",
    query: "artist:sam",
  });
});

test("autocomplete keeps the previous suggestions while typing and answers backspaces from cache", async ({
  page,
}) => {
  const requests: string[] = [];
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  const names: Record<string, string> = {
    "artist:sam": "Sam Early",
    "artist:samp": "Sampo Later",
  };
  await page.route("**/api/doujin/suggestions", async (route) => {
    const { query } = route.request().postDataJSON() as { query: string };
    requests.push(query);
    if (query === "artist:samp") await held;
    const name = names[query] ?? "Unrelated";
    await route.fulfill({
      json: [
        { source: "hitomi", type: "artist", name, filter: `artist:"${name}"` },
      ],
    });
  });
  await openUnifiedTab(page);
  const input = page.getByRole("combobox", {
    name: "Search galleries",
    exact: true,
  });
  const early = page.getByRole("option", { name: /Sam Early/ });
  const later = page.getByRole("option", { name: /Sampo Later/ });
  const searching = page.getByText("Searching tags…", { exact: true });

  // A burst of keystrokes is one debounced lookup.
  await input.click();
  await input.pressSequentially("artist:sam");
  await expect(early).toBeVisible();
  expect(requests).toEqual(["artist:sam"]);

  // While the next lookup is pending the previous list stays put.
  await input.press("p");
  await expect.poll(() => requests).toEqual(["artist:sam", "artist:samp"]);
  await expect(early).toBeVisible();
  await expect(searching).toBeHidden();
  release?.();
  await expect(later).toBeVisible();
  await expect(early).toBeHidden();

  // Backspacing to a prefix fetched moments ago needs no request.
  await input.press("Backspace");
  await expect(early).toBeVisible();
  await expect(searching).toBeHidden();
  // Longer than the debounce, so a lookup would have been sent by now.
  await page.waitForTimeout(500);
  expect(requests).toEqual(["artist:sam", "artist:samp"]);

  // Refocusing shows the cached list straight away, too.
  await input.blur();
  await expect(early).toBeHidden();
  await input.focus();
  await expect(early).toBeVisible();
  await page.waitForTimeout(500);
  expect(requests).toEqual(["artist:sam", "artist:samp"]);

  // Cached suggestions select from the keyboard as before.
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(input).toHaveValue('artist:"Sam Early" ');
});

test("unified search groups the same work across providers with variant provenance", async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await openUnifiedTab(page);
  await runUnifiedQuery(page, "artist:e2e-unified");

  // The cross-provider duplicate collapses into one entry: 2 unique, not 3.
  // Both lanes are exhausted, so the exact total is reported too.
  await expect(page.locator('p[role="status"]')).toHaveText(
    "2 galleries across sources"
  );
  await expect(page.getByRole("article")).toHaveCount(2);

  // The grouped card names its second real source.
  const grouped = page
    .getByRole("article")
    .filter({ hasText: "Unified Fixture Work" });
  await expect(grouped).toContainText("Also on:");
  await expect(grouped.getByLabel("Also found on nHentai")).toBeVisible();

  // Provider chips: both configured lanes searched; the missing account
  // explains itself with a path to Settings.
  const chips = page.getByLabel("Provider status for this search");
  await expect(chips).toContainText("Hitomi.la");
  await expect(chips).toContainText("nHentai");
  await expect(chips).toContainText("Save your E-Hentai/ExHentai account");

  // The detail modal offers every real variant of the entry.
  await page
    .getByRole("button", {
      name: "View details for Unified Fixture Work",
      exact: true,
    })
    .click();
  const group = page.getByRole("radiogroup", {
    name: "Available from",
    exact: true,
  });
  await expect(group.getByRole("radio")).toHaveCount(2);
  await expect(group).toContainText("nHentai");
  await expect(group).toContainText("Hitomi.la");
  await expect(
    group.getByRole("radio").filter({ hasText: "nHentai" })
  ).toContainText("[Digital]");
  await page.getByRole("dialog").evaluate(async (element) => {
    await Promise.allSettled(
      element
        .getAnimations({ subtree: true })
        .filter(
          (animation) => animation.effect?.getTiming().iterations !== Infinity
        )
        .map((animation) => animation.finished)
    );
  });
  await page.screenshot({
    path: `.impeccable/review/unified-grouped-${testInfo.project.name}.png`,
  });

  expect(errors).toEqual([]);
});

test("a failed lane keeps the other lanes visible and retries once", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await openUnifiedTab(page);
  await runUnifiedQuery(page, "artist:e2e-unified-partial");

  // The surviving hitomi result is delivered; the nHentai lane reports its
  // failure with a scoped retry offer.
  await expect(page.locator('p[role="status"]')).toHaveText(
    "Showing 1 gallery"
  );
  await expect(page.getByRole("article")).toHaveCount(1);
  const chips = page.getByLabel("Provider status for this search");
  await expect(chips).toContainText("nHentai");
  const retry = page.getByRole("button", {
    name: "Retry nHentai",
    exact: true,
  });
  await expect(retry).toBeVisible();

  // The retry re-fetches only the failed lane: the surviving result is
  // untouched and the one-time retry budget is consumed.
  await retry.click();
  await expect(page.locator('p[role="status"]')).toHaveText(
    "Showing 1 gallery"
  );
  await expect(page.getByRole("article")).toHaveCount(1);
  await expect(
    page.getByRole("button", { name: "Retry nHentai", exact: true })
  ).toHaveCount(0);

  expect(errors).toEqual([]);
});

// ---------------- Back navigation ----------------

const UNIFIED_SEARCH_URL = "**/api/doujin/search/unified";

async function leaveForHome(page: Page) {
  const toggle = page.getByRole("button", {
    name: "Open navigation",
    exact: true,
  });
  if (await toggle.isVisible()) await toggle.click();
  await page
    .getByRole("navigation", { name: "Primary navigation" })
    .getByRole("link", { name: "Home", exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
}

function recordUnifiedSearches(page: Page) {
  const bodies: Record<string, unknown>[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/doujin/search/unified")
      bodies.push(request.postDataJSON());
  });
  return bodies;
}

test("Back to an All sources search shows its cards at once without searching again", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const searches = recordUnifiedSearches(page);

  await openUnifiedTab(page);
  await runUnifiedQuery(page, "artist:e2e-unified");
  const status = page.locator('p[role="status"]');
  await expect(status).toHaveText("2 galleries across sources");
  expect(searches).toHaveLength(1);

  await leaveForHome(page);
  await page.goBack();

  await expect(status).toHaveText("2 galleries across sources");
  await expect(page.getByRole("article")).toHaveCount(2);
  await expect(
    page.getByRole("article").filter({ hasText: "Unified Fixture Work" })
  ).toContainText("Also on:");
  await expect(
    page.getByRole("combobox", { name: "Search galleries", exact: true })
  ).toHaveValue("artist:e2e-unified");
  // Longer than any restart would take to send its request.
  await page.waitForTimeout(500);
  expect(searches).toHaveLength(1);
  expect(errors).toEqual([]);
});

// A routed page 1 with a continuation, so Load more can follow a restore.
const routedQuery = "artist:e2e-back-continue";
function routedEntry(id: string) {
  const title = `Back Fixture ${id}`;
  const result = {
    source: "hitomi",
    galleryId: id,
    title,
    coverUrl: null,
    language: "english",
    tags: [],
    artists: ["e2e-back-continue"],
    pageCount: 20,
    url: `https://hitomi.la/doujinshi/${id}.html`,
    uploadedAt: "2026-10-01T00:00:00.000Z",
  };
  return {
    entryId: `hitomi:${id}`,
    primary: result,
    variants: [
      {
        source: "hitomi",
        galleryId: id,
        title,
        coverUrl: null,
        url: result.url,
        artists: result.artists,
        language: result.language,
        pageCount: result.pageCount,
        uploadedAt: result.uploadedAt,
        providerPosition: 1,
      },
    ],
  };
}
function routedPage(ids: string[], nextCursor: string | null) {
  return {
    items: ids.map(routedEntry),
    updates: [],
    nextCursor,
    hasMore: nextCursor !== null,
    loadedUniqueCount: ids.length,
    providers: [{ source: "hitomi", status: "success", retryable: false }],
  };
}

test("All sources keeps the focused control across windowing and column changes", async ({
  page,
}) => {
  const append = Promise.withResolvers<void>();
  await page.route(UNIFIED_SEARCH_URL, async (route) => {
    const more = !!route.request().postDataJSON().cursor;
    if (more) await append.promise;
    const ids = Array.from({ length: more ? 50 : 100 }, (_, i) =>
      String(i + (more ? 101 : 1))
    );
    await route.fulfill({
      json: {
        ...routedPage(ids, more ? null : "next"),
        loadedUniqueCount: more ? 150 : 100,
      },
    });
  });
  await openUnifiedTab(page);
  await runUnifiedQuery(page, routedQuery);
  await page.getByRole("button", { name: "Load more", exact: true }).click();
  const details = page.getByRole("button", {
    name: "View details for Back Fixture 99",
    exact: true,
  });
  await details.focus();
  append.resolve();
  await expect(page.locator('p[role="status"]')).toContainText("150 galleries");
  await expect(details).toBeFocused();
  const width = () =>
    details.evaluate((el) => el.closest("article")!.clientWidth);
  const previousWidth = await width();
  await page.setViewportSize({ width: 900, height: 800 });
  await expect.poll(width).not.toBe(previousWidth);
  await expect(details).toBeFocused();
});

test("Load more checks only new galleries after a minute and keeps large grids windowed", async ({
  page,
}) => {
  // Home also checks its Following previews against the library. Finish
  // navigating away before recording requests from the search grid.
  await openUnifiedTab(page);
  const checked: string[][] = [];
  await page.route("**/api/downloads/library-matches", (route) => {
    const { items } = route.request().postDataJSON() as {
      items: { galleryId: string }[];
    };
    checked.push(items.map((item) => item.galleryId));
    return route.fulfill({ json: { reports: [], warnings: [] } });
  });
  const pages = Array.from({ length: 3 }, (_, n) =>
    Array.from({ length: 50 }, (_item, i) => String(50 * n + i + 1))
  );
  await page.route(UNIFIED_SEARCH_URL, (route) => {
    const n = Number(route.request().postDataJSON().cursor ?? 0);
    return route.fulfill({
      json: {
        ...routedPage(pages[n], n === 2 ? null : String(n + 1)),
        loadedUniqueCount: 50 * (n + 1),
      },
    });
  });
  const now = Date.now();
  await page.clock.setFixedTime(now);
  await runUnifiedQuery(page, routedQuery);
  const cards = page.getByRole("article");
  await expect(cards.last()).toHaveCSS("content-visibility", "auto");
  await expect.poll(() => checked).toEqual(pages.slice(0, 1));
  for (let n = 1; n < pages.length; n++) {
    await page.clock.setFixedTime(now + n * 65_000);
    await page.getByRole("button", { name: "Load more", exact: true }).click();
    await expect.poll(() => checked).toEqual(pages.slice(0, n + 1));
  }
  await expect(page.locator('p[role="status"]')).toContainText("150 galleries");
  await expect.poll(() => cards.count()).toBeLessThan(100);
  const scrollTo = (end: boolean) =>
    page.locator("main").evaluate((el, bottom) => {
      el.scrollTop = bottom ? el.scrollHeight : 0;
    }, end);
  await scrollTo(true);
  await expect(
    page.getByText("Back Fixture 150", { exact: true })
  ).toBeInViewport();
  await expect(page.getByText("Back Fixture 1", { exact: true })).toHaveCount(
    0
  );
  await scrollTo(false);
  await expect(
    page.getByText("Back Fixture 1", { exact: true })
  ).toBeInViewport();
  await expect(page.getByText("Back Fixture 150", { exact: true })).toHaveCount(
    0
  );
});

test("a later edition joins the selected group and can replace its download target", async ({
  page,
  isMobile,
}) => {
  const first = routedEntry("one");
  const alternate = {
    ...first.variants[0],
    source: "nhentai",
    galleryId: "two",
    title: "Later edition",
  };
  await page.route("**/api/doujin/gallery", (route) => {
    const item =
      route.request().postDataJSON().source === "nhentai"
        ? alternate
        : first.primary;
    return route.fulfill({
      json: { ...item, tags: [], previewPages: [], coverUrl: "/cover.jpg" },
    });
  });
  await page.route(UNIFIED_SEARCH_URL, (route) =>
    route.fulfill({
      json: route.request().postDataJSON().cursor
        ? {
            ...routedPage(["three"], null),
            updates: [{ ...first, variants: [alternate] }],
            loadedUniqueCount: 2,
          }
        : routedPage(["one"], "next"),
    })
  );
  await openUnifiedTab(page);
  await runUnifiedQuery(page, routedQuery);
  const click = (name: string) =>
    page.getByRole("button", { name, exact: true }).click();
  await click("Select galleries");
  await click("Select Back Fixture one");
  await click("Done selecting");
  await click("Load more");
  await expect(page.getByLabel("Also found on nHentai")).toBeVisible();
  await click("View details for Back Fixture one");
  const variant = page.getByRole("radio").filter({ hasText: "Later edition" });
  await variant.click();
  await expect(variant).toBeChecked();
  await page.keyboard.press("Escape");
  if (isMobile) await click("Show list");
  const list = page.getByRole("list", { name: "Selected galleries" });
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(list).toContainText("Later edition");
});

for (const sessionLost of [false, true]) {
  test(
    sessionLost
      ? "Load more on a restored search whose session expired starts the search again"
      : "Load more continues a search restored by Back",
    async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const searches = recordUnifiedSearches(page);
      await page.route(UNIFIED_SEARCH_URL, (route) => {
        const body = route.request().postDataJSON() as { cursor?: string };
        if (!body.cursor)
          return route.fulfill({ json: routedPage(["b1", "b2"], "c1") });
        if (sessionLost)
          return route.fulfill({
            status: 410,
            json: {
              error:
                "This search session has expired. Your query is kept — start the search again.",
              kind: "expired",
            },
          });
        return route.fulfill({ json: routedPage(["b3"], null) });
      });

      await openUnifiedTab(page);
      await runUnifiedQuery(page, routedQuery);
      const articles = page.getByRole("article");
      await expect(articles).toHaveCount(2);

      await leaveForHome(page);
      await page.goBack();
      await expect(articles).toHaveCount(2);
      expect(searches).toHaveLength(1);

      await page
        .getByRole("button", { name: "Load more", exact: true })
        .click();
      if (sessionLost) {
        // The query searches afresh: page 1 again, no dead-end error.
        await expect.poll(() => searches.length).toBe(3);
        expect(searches[1]).toMatchObject({ cursor: "c1" });
        expect(searches[2]).toMatchObject({ query: routedQuery });
        await expect(articles).toHaveCount(2);
        await expect(
          page.getByText("This search needs to start again", { exact: true })
        ).toHaveCount(0);
        await expect(
          page.getByRole("button", { name: "Load more", exact: true })
        ).toBeEnabled();
      } else {
        await expect(articles).toHaveCount(3);
        await expect(
          articles.filter({ hasText: "Back Fixture b3" })
        ).toBeVisible();
        expect(searches).toHaveLength(2);
        expect(searches[1]).toMatchObject({ cursor: "c1" });
      }
      expect(errors).toEqual([]);
    }
  );
}
