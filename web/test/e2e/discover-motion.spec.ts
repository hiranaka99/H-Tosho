import { expect, test, type Page } from "@playwright/test";

// Discover tab switches, streaming and paging stay cheap: a tab switch runs
// the panel's one animation without measuring every card, streaming appends
// leave existing cards alone, each switch writes session state once, and the
// pager warms the next page before it is clicked.

const STATE_KEY = "h-tosho:downloader-state";
const PAGE_SIZE = 25;

interface MotionProbe {
  cardReads: number;
  animations: { target: string; moves: boolean }[];
  stateWrites: number;
}

async function installProbe(page: Page) {
  await page.addInitScript((stateKey) => {
    const probe = { cardReads: 0, animations: [], stateWrites: 0 } as {
      cardReads: number;
      animations: { target: string; moves: boolean }[];
      stateWrites: number;
    };
    (window as unknown as { motionProbe: typeof probe }).motionProbe = probe;
    const rect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.matches("[data-gallery-motion-id]")) probe.cardReads++;
      return rect.call(this);
    };
    const animate = Element.prototype.animate;
    Element.prototype.animate = function (
      this: Element,
      keyframes: Keyframe[] | PropertyIndexedKeyframes | null,
      options?: number | KeyframeAnimationOptions
    ) {
      const first = Array.isArray(keyframes) ? keyframes[0] : undefined;
      probe.animations.push({
        target: this.matches("[data-gallery-motion-id]")
          ? "card"
          : this.getAttribute("role") === "tabpanel"
            ? "panel"
            : this.tagName.toLowerCase(),
        moves: String(first?.transform ?? "").startsWith("translate("),
      });
      return animate.call(this, keyframes, options);
    };
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key === stateKey) probe.stateWrites++;
      return setItem.call(this, key, value);
    };
  }, STATE_KEY);
}

const readProbe = (page: Page) =>
  page.evaluate(
    () => (window as unknown as { motionProbe: MotionProbe }).motionProbe
  );

const resetProbe = (page: Page) =>
  page.evaluate(() => {
    const probe = (window as unknown as { motionProbe: MotionProbe })
      .motionProbe;
    probe.cardReads = 0;
    probe.animations = [];
    probe.stateWrites = 0;
  });

/** Click a tab and let the commit, its effects and two frames run. */
async function switchTab(page: Page, name: string) {
  await page.getByRole("tab", { name, exact: true }).click();
  await expect(page.getByRole("tab", { name, exact: true })).toHaveAttribute(
    "aria-selected",
    "true"
  );
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve))
      )
  );
}

function gallery(id: string, title: string) {
  return {
    source: "hitomi",
    galleryId: id,
    title,
    artists: [],
    tags: [],
    pageCount: 20,
  };
}

const picks = Array.from({ length: 6 }, (_, i) =>
  gallery(`motion-pick-${i + 1}`, `Motion pick ${i + 1}`)
);

/** Every native search page: 60 hitomi results, reversed for any other sort. */
function searchItems(offset: number, limit: number, sort?: string) {
  const all = Array.from({ length: 60 }, (_, i) =>
    gallery(`motion-result-${i + 1}`, `Motion result ${i + 1}`)
  );
  const ordered = sort ? all.toReversed() : all;
  return ordered.slice(offset, offset + limit);
}

test.beforeEach(async ({ page }) => {
  await installProbe(page);
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({
      json: {
        date: "2026-10-12",
        generatedAt: "2026-10-12T00:00:00Z",
        mode: "popular",
        profile: { artists: [], tags: [], series: [], language: null },
        items: picks.map((pick) => ({ ...pick, reasons: [] })),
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

/** Route native search and record each page request's offset. */
async function routeSearch(page: Page) {
  const offsets: number[] = [];
  await page.route("**/api/doujin/search", async (route) => {
    const body = route.request().postDataJSON() as {
      offset: number;
      limit: number;
      sort?: string;
    };
    offsets.push(body.offset);
    await route.fulfill({
      json: {
        items: searchItems(body.offset, body.limit, body.sort),
        total: 60,
      },
    });
  });
  await page.route("**/api/downloads/library-matches", (route) =>
    route.fulfill({ json: { reports: [], warnings: [] } })
  );
  return offsets;
}

test("a tab switch runs one panel animation, measures no cards and writes session state once", async ({
  page,
}) => {
  await routeSearch(page);
  await page.goto("/downloader?source=hitomi&q=motion");
  await expect(page.getByRole("article")).toHaveCount(PAGE_SIZE);
  await expect(page.getByRole("article").last()).toHaveCSS(
    "content-visibility",
    "auto"
  );
  await switchTab(page, "For you");
  await expect(page.getByText("Motion pick 6", { exact: true })).toBeVisible();
  // Let the deep link settle before measuring the switches themselves.
  await page.waitForTimeout(500);

  for (const [name, title] of [
    ["Search", "Motion result 1"],
    ["For you", "Motion pick 1"],
  ] as const) {
    await resetProbe(page);
    await switchTab(page, name);
    await expect(page.getByText(title, { exact: true })).toBeVisible();
    const probe = await readProbe(page);
    expect(probe.cardReads, `${name}: card measurements`).toBe(0);
    expect(
      probe.animations.map((animation) => animation.target),
      `${name}: animations`
    ).toEqual(["panel"]);
    // The debounced search-state writer gets its window too.
    await page.waitForTimeout(400);
    expect((await readProbe(page)).stateWrites, `${name}: writes`).toBe(1);
    // Nor are the cards measured once the panel's entrance has settled.
    await page.waitForTimeout(400);
    expect(
      (await readProbe(page)).cardReads,
      `${name}: settled card measurements`
    ).toBe(0);
  }
});

test("after a tab switch, a user reorder still slides the cards", async ({
  page,
}) => {
  await routeSearch(page);
  await page.goto("/downloader?source=hitomi&q=motion");
  await expect(page.getByRole("article")).toHaveCount(PAGE_SIZE);
  await switchTab(page, "For you");
  await switchTab(page, "Search");
  await expect(page.getByRole("article")).toHaveCount(PAGE_SIZE);
  await page.waitForTimeout(800);

  // The other sort returns the same galleries in reverse: page 1 becomes
  // results 60..36, so the cards that stay on screen move.
  await resetProbe(page);
  const sort = page.getByLabel("Sort results", { exact: true });
  const other = await sort.locator("option").nth(1).getAttribute("value");
  await sort.selectOption(other!);
  await expect(page.getByRole("article").first()).toContainText(
    "Motion result 60"
  );
  await expect
    .poll(async () =>
      (await readProbe(page)).animations.some(
        (animation) => animation.target === "card"
      )
    )
    .toBe(true);
});

test("hovering or focusing Next prefetches that page so clicking shows it at once", async ({
  page,
}, testInfo) => {
  const offsets = await routeSearch(page);
  await page.goto("/downloader?source=hitomi&q=motion");
  await expect(page.getByRole("article")).toHaveCount(PAGE_SIZE);
  expect(offsets).toEqual([0]);

  const next = page.getByRole("button", { name: "Next", exact: true });
  if (testInfo.project.name === "desktop") await next.hover();
  else await next.focus();
  await expect.poll(() => offsets).toEqual([0, PAGE_SIZE]);

  await next.click();
  await expect(
    page.getByText(`Motion result ${PAGE_SIZE + 1}`, { exact: true })
  ).toBeVisible({ timeout: 1000 });
  expect(offsets.filter((offset) => offset === PAGE_SIZE)).toHaveLength(1);
});

test("the gallery shortlist reveals large selections in batches without motion tracking", async ({
  page,
}, testInfo) => {
  await routeSearch(page);
  await page.goto("/downloader?source=hitomi&q=motion");
  await page
    .getByRole("button", { name: "Select galleries", exact: true })
    .click();
  const bar = page.getByRole("region", { name: "Gallery selection" });
  for (const first of [1, 26, 51]) {
    if (first > 1)
      await page.getByRole("button", { name: "Next", exact: true }).click();
    await expect(page.getByRole("article").first()).toContainText(
      `Motion result ${first}`
    );
    await bar.getByRole("button", { name: "Select all on page" }).click();
  }
  await expect(
    bar.getByRole("button", { name: "Download each (60)" })
  ).toBeVisible();
  if (testInfo.project.name === "mobile")
    await bar.getByRole("button", { name: "Show list" }).click();
  const rows = bar.getByRole("listitem");
  await expect(rows).toHaveCount(50);
  await expect(bar.locator("[data-gallery-shortlist-id]")).toHaveCount(0);
  await bar.getByRole("button", { name: "Show more" }).click();
  await expect(rows).toHaveCount(60);
  await rows
    .last()
    .getByRole("button", { name: /Remove/ })
    .click();
  await expect(
    bar.getByRole("button", { name: "Download each (59)" })
  ).toBeVisible();
});

test("streaming All sources cards neither animates nor re-measures existing cards, and ownership still shows", async ({
  page,
}) => {
  const checked: string[][] = [];
  await page.route("**/api/downloads/library-matches", async (route) => {
    const body = route.request().postDataJSON() as {
      items: { source: string; galleryId: string }[];
    };
    checked.push(body.items.map((item) => `${item.source}:${item.galleryId}`));
    await route.fulfill({
      json: {
        reports: body.items
          .filter((item) => item.galleryId === "e2e-unified-2")
          .map((item) => ({
            source: item.source,
            galleryId: item.galleryId,
            title: "Unified Fixture Second",
            matches: [
              {
                title: "Unified Fixture Second",
                source: "kavita",
                galleryId: "1",
                artists: [],
                status: "In library",
                reasons: ["title"],
                confirmed: true,
              },
            ],
          })),
        warnings: [],
      },
    });
  });
  await page.goto("/downloader?tab=unified");
  await expect(
    page.getByRole("radio", { name: "All sources", exact: true })
  ).toBeChecked();
  await page.waitForTimeout(500);
  await resetProbe(page);

  await page
    .getByLabel("Search galleries", { exact: true })
    .fill("artist:e2e-unified");
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator('p[role="status"]')).toHaveText(
    "2 galleries across sources"
  );
  await expect(
    page.getByRole("button", {
      name: "Unified Fixture Second already in library",
      exact: true,
    })
  ).toBeVisible();

  const probe = await readProbe(page);
  expect(probe.animations.filter((a) => a.target === "card")).toEqual([]);
  // At most one baseline read, never a pass per append.
  expect(probe.cardReads).toBeLessThanOrEqual(2);
  // Each gallery is asked about once, in batches rather than per append.
  const keys = checked.flat();
  expect(new Set(keys).size).toBe(keys.length);
  expect(checked.length).toBeLessThanOrEqual(2);
});
